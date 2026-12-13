use super::*;
use feedtorrent_bep::{
    bep44::{signing_bytes, BencodedValue},
    bep46,
};
use sha1::{Digest, Sha1};

pub(crate) const PUBLICATION_SALT: &[u8] = b"my98/publication/v1";
fn hex(b: &[u8]) -> String {
    b.iter().map(|b| format!("{b:02x}")).collect()
}
#[cfg(test)]
fn key(bytes: &[u8]) -> Result<feedtorrent_bep::bep44::MutableKey> {
    feedtorrent_bep::bep44::MutableKey::new(
        bytes
            .try_into()
            .map_err(|_| operation("Invalid publication key".into()))?,
        PUBLICATION_SALT.to_vec(),
    )
    .map_err(|e| operation(e.to_string()))
}
fn protocol(value: serde_json::Value) -> Result<serde_json::Value> {
    feedtorrent_client::dispatch(value).map_err(|e| operation(e.to_string()))
}
fn tracker_values(value: &str) -> Result<Vec<String>> {
    let values: Vec<String> = serde_json::from_str(value).map_err(|e| operation(e.to_string()))?;
    if values.is_empty() || values.len() > 16 {
        return Err(operation("Configure WebRTC trackers".into()));
    }
    Ok(values)
}
pub(crate) fn piece_hash(bytes: &[u8]) -> Result<Vec<u8>> {
    if bytes.is_empty() || bytes.len() > 262144 {
        return Err(operation("Invalid publication piece".into()));
    }
    Ok(Sha1::digest(bytes).to_vec())
}
pub(crate) fn publication_metadata(
    size: u64,
    hashes: &[u8],
    public: &[u8],
    tracker_json: &str,
) -> Result<String> {
    let disk = component_metadata(size, hashes, "disk", tracker_json)?;
    let mut result: serde_json::Value = serde_json::from_str(&catalog_metadata(
        &serde_json::json!([{"kind":"disk","metadata":disk}]).to_string(),
        public,
        tracker_json,
    )?)
    .map_err(|e| operation(e.to_string()))?;
    result["diskMetadata"] = serde_json::json!(disk);
    serde_json::to_string(&result).map_err(|e| operation(e.to_string()))
}
pub(crate) fn component_metadata(
    size: u64,
    hashes: &[u8],
    kind: &str,
    tracker_json: &str,
) -> Result<Vec<u8>> {
    let name = match kind {
        "disk" => "disk.my98",
        "disk2" => "disk2.my98",
        "state" => "state.my98state",
        "profile" => "profile.json",
        _ => return Err(operation("Invalid component role".into())),
    };
    if size == 0
        || size > 2u64.pow(40) + 2u64.pow(30) + 198
        || hashes.len() != size.div_ceil(262144) as usize * 20
        || hashes.len() > 8 * 1024 * 1024 - 4096
    {
        return Err(operation(
            "Publication exceeds supported metadata size".into(),
        ));
    }
    let result = protocol(
        serde_json::json!({"op":"file","name":name,"size":size,"hashes":hashes,"pieceLength":262144,"trackers":tracker_values(tracker_json)?}),
    )?;
    serde_json::from_value(result["metadata"].clone()).map_err(|e| operation(e.to_string()))
}

pub(crate) fn catalog_metadata(entries: &str, public: &[u8], tracker_json: &str) -> Result<String> {
    #[derive(serde::Deserialize)]
    struct Component {
        kind: String,
        metadata: Vec<u8>,
    }
    let entries: Vec<Component> =
        serde_json::from_str(entries).map_err(|e| operation(e.to_string()))?;
    let mut kinds = std::collections::BTreeSet::new();
    if entries.is_empty() || entries.len() > 4 || !entries.iter().any(|e| e.kind == "disk") {
        return Err(operation("Catalog requires a disk".into()));
    }
    let mut rows = Vec::new();
    for entry in &entries {
        if !["disk", "disk2", "state", "profile"].contains(&entry.kind.as_str())
            || !kinds.insert(&entry.kind)
            || entry.metadata.is_empty()
            || entry.metadata.len() > 8 * 1024 * 1024
        {
            return Err(operation("Invalid catalog component".into()));
        }
        rows.push(serde_json::json!({"path":[format!("{}.torrent",entry.kind)],"metadata":entry.metadata}));
    }
    let result = protocol(
        serde_json::json!({"op":"catalog","name":"my98","identity":{"key":hex(public),"salt":hex(PUBLICATION_SALT)},"entries":rows,"trackers":tracker_values(tracker_json)?}),
    )?;
    serde_json::to_string(&serde_json::json!({"catalogMetadata":result["metadata"],"catalogPayload":result["payload"],"infoHash":result["infoHash"]})).map_err(|e| operation(e.to_string()))
}

impl Engine {
    pub(crate) fn snapshot(&self, original: bool) -> Result<Self> {
        let image = self
            .image
            .as_ref()
            .ok_or_else(|| operation("No disk open".into()))?;
        Ok(Self {
            identity: self.identity.clone(),
            image: Some(Image {
                source: image.source.clone(),
                size: image.size,
                disk: Disk::from_read_key(
                    image.disk.export_read_key().map_err(operation)?.to_vec(),
                )
                .map_err(operation)?,
                dirty: if original {
                    BTreeMap::new()
                } else {
                    image.dirty.clone()
                },
                cache: Cache::new(),
            }),
            build: None,
            revision: self.revision,
            hash: None,
            unchanged: None,
        })
    }
    pub(crate) fn fresh(&self) -> Result<Self> {
        self.identity()?;
        Ok(Self {
            identity: self.identity.clone(),
            image: None,
            build: None,
            revision: 0,
            hash: None,
            unchanged: None,
        })
    }
    pub(crate) fn sign_publication(&self, infohash: &[u8], sequence: &str) -> Result<String> {
        let hash: [u8; 20] = infohash
            .try_into()
            .map_err(|_| operation("Invalid publication hash".into()))?;
        let seq: i64 = sequence
            .parse()
            .map_err(|_| operation("Invalid publication sequence".into()))?;
        if seq < 0 || seq.to_string() != sequence {
            return Err(operation("Invalid publication sequence".into()));
        }
        let identity = self.identity()?;
        let public = identity.public_key().map_err(operation)?;
        let value: BencodedValue = bep46::encode_payload(hash);
        let signed =
            signing_bytes(&value, seq, PUBLICATION_SALT).map_err(|e| operation(e.to_string()))?;
        let signature = identity.sign(&signed).map_err(operation)?;
        serde_json::to_string(&serde_json::json!({"key":hex(&public),"salt":hex(PUBLICATION_SALT),"sequence":sequence,"signature":hex(&signature),"value":hex(value.as_bytes())})).map_err(|e|operation(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::executor::block_on;
    use std::cell::RefCell;
    #[derive(Default)]
    struct Memory(RefCell<HashMap<String, Vec<u8>>>);
    #[async_trait::async_trait(?Send)]
    impl Io for Memory {
        async fn read(&self, id: &str, offset: u64, length: usize) -> Result<Vec<u8>> {
            self.0
                .borrow()
                .get(id)
                .and_then(|b| b.get(offset as usize..offset as usize + length))
                .map(|b| b.to_vec())
                .ok_or_else(|| error("IO_ERROR", "Missing test range"))
        }
    }
    fn engine() -> Engine {
        Engine::new("publication test", b"public password".to_vec(), "main").unwrap()
    }
    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }
    #[test]
    fn catalog_supports_three_independent_components() {
        let e = engine();
        let public = e.identity().unwrap().public_key().unwrap();
        let trackers = "[\"wss://tracker.test\"]";
        let mut components = vec![];
        for kind in ["disk", "state", "profile"] {
            let payload = vec![42; 100];
            let hashes = piece_hash(&payload).unwrap();
            let metadata =
                component_metadata(payload.len() as u64, &hashes, kind, trackers).unwrap();
            components.push(serde_json::json!({"kind":kind,"metadata":metadata}));
        }
        let value: serde_json::Value = serde_json::from_str(
            &catalog_metadata(
                &serde_json::to_string(&components).unwrap(),
                &public,
                trackers,
            )
            .unwrap(),
        )
        .unwrap();
        let metadata: Vec<u8> = serde_json::from_value(value["catalogMetadata"].clone()).unwrap();
        let feed = feedtorrent_bep::bep49::Feed::from_metainfo(&metadata).unwrap();
        assert_eq!(
            feed.entries()
                .iter()
                .filter(|e| e.kind() != feedtorrent_bep::bep49::EntryKind::Padding)
                .count(),
            3
        );
        components.push(components[0].clone());
        assert!(catalog_metadata(
            &serde_json::to_string(&components).unwrap(),
            &public,
            trackers
        )
        .is_err());
    }
    #[test]
    fn catalog_has_only_disk_and_authenticates_exact_metainfo() {
        let e = engine();
        let public = e.identity().unwrap().public_key().unwrap();
        let payload = vec![19; 262145];
        let hashes: Vec<u8> = payload
            .chunks(262144)
            .flat_map(|b| piece_hash(b).unwrap())
            .collect();
        let json = publication_metadata(
            payload.len() as u64,
            &hashes,
            &public,
            "[\"wss://tracker.test\"]",
        )
        .unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        let disk: Vec<u8> = serde_json::from_value(v["diskMetadata"].clone()).unwrap();
        let meta: Vec<u8> = serde_json::from_value(v["catalogMetadata"].clone()).unwrap();
        let data: Vec<u8> = serde_json::from_value(v["catalogPayload"].clone()).unwrap();
        let feed = feedtorrent_bep::bep49::Feed::from_metainfo(&meta).unwrap();
        assert_eq!(hex(&feed.infohash()), v["infoHash"]);
        assert_eq!(feed.fields().source, Some(key(&public).unwrap()));
        let entries: Vec<_> = feed.items().collect();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path(), ["disk.torrent"]);
        assert_eq!(entries[0].sha1(), Some(Sha1::digest(&disk).into()));
        assert!(data.starts_with(&disk));
        assert!(data[disk.len()..].iter().all(|b| *b == 0));
        let pieces: Vec<u8> = data
            .chunks(feed.piece_length() as usize)
            .flat_map(|b| Sha1::digest(b).to_vec())
            .collect();
        assert_eq!(pieces, feed.pieces());
        assert!(
            publication_metadata(262145, &hashes[..20], &public, "[\"wss://tracker.test\"]")
                .is_err()
        );
    }
    #[test]
    fn catalog_supports_two_disks_and_independent_state_profiles() {
        let e = engine();
        let public = e.identity().unwrap().public_key().unwrap();
        let trackers = "[\"wss://tracker.test\"]";
        let mut components = vec![];
        for (index, kind) in ["disk", "disk2", "state", "profile"].iter().enumerate() {
            let hashes = piece_hash(&[index as u8; 100]).unwrap();
            let metadata = component_metadata(100, &hashes, kind, trackers).unwrap();
            components.push(serde_json::json!({"kind":kind,"metadata":metadata}));
        }
        let result: serde_json::Value = serde_json::from_str(
            &catalog_metadata(
                &serde_json::to_string(&components).unwrap(),
                &public,
                trackers,
            )
            .unwrap(),
        )
        .unwrap();
        let metadata: Vec<u8> = serde_json::from_value(result["catalogMetadata"].clone()).unwrap();
        let feed = feedtorrent_bep::bep49::Feed::from_metainfo(&metadata).unwrap();
        assert_eq!(feed.items().count(), 4);
        assert!(feed.items().any(|item| item.path() == ["disk2.torrent"]));
        components.push(components[1].clone());
        assert!(catalog_metadata(
            &serde_json::to_string(&components).unwrap(),
            &public,
            trackers
        )
        .is_err());
        components.retain(|entry| entry["kind"] != "disk");
        assert!(catalog_metadata(
            &serde_json::to_string(&components).unwrap(),
            &public,
            trackers
        )
        .is_err());
    }
    #[test]
    fn signed_sequence_is_exact_and_fresh_identity_has_no_disk() {
        let e = engine();
        let fresh = e.fresh().unwrap();
        assert!(fresh.describe().is_err());
        let v: serde_json::Value = serde_json::from_str(
            &fresh
                .sign_publication(&[31; 20], "9223372036854775807")
                .unwrap(),
        )
        .unwrap();
        let record = feedtorrent_bep::bep44::MutableRecord::verify(
            key(&unhex(v["key"].as_str().unwrap())).unwrap(),
            i64::MAX,
            BencodedValue::parse(&unhex(v["value"].as_str().unwrap())).unwrap(),
            unhex(v["signature"].as_str().unwrap()).try_into().unwrap(),
        )
        .unwrap();
        assert_eq!(record.sequence(), i64::MAX);
        for seq in ["-1", "01", "9223372036854775808"] {
            assert!(e.sign_publication(&[31; 20], seq).is_err());
        }
    }
    #[test]
    fn snapshot_build_preserves_owner_overlay_and_read_only_original() {
        let io = Memory::default();
        io.0.borrow_mut().insert("raw".into(), vec![0; 65536 + 512]);
        let mut e = engine();
        e.begin_create("raw".into(), 65536 + 512).unwrap();
        let mut packed = e.header().unwrap();
        while let Some(b) = block_on(e.next(&io)).unwrap() {
            packed.extend(b);
        }
        let size = packed.len() as u64;
        io.0.borrow_mut().insert("base".into(), packed);
        e.accept(&io, "base".into(), size).unwrap();
        block_on(e.write(&io, 17, &[59])).unwrap();
        let before = e.describe().unwrap();
        let mut snap = e.snapshot(false).unwrap();
        assert!(block_on(snap.begin_save(&io)).unwrap());
        while block_on(snap.next(&io)).unwrap().is_some() {}
        assert_eq!(e.describe().unwrap().dirty_bytes, before.dirty_bytes);
        assert_eq!(block_on(e.read(&io, 17, 1)).unwrap(), [59]);
        let mut ro = block_on(Engine::open_read_only(
            &io,
            "base".into(),
            size,
            e.export_read_key().unwrap().to_vec(),
        ))
        .unwrap();
        block_on(ro.write(&io, 17, &[71])).unwrap();
        let mut original = ro.snapshot(true).unwrap();
        assert_eq!(block_on(original.read(&io, 17, 1)).unwrap(), [0]);
        assert_eq!(block_on(ro.read(&io, 17, 1)).unwrap(), [71]);
        assert_eq!(ro.fresh().err().unwrap().code, "READ_ONLY");
        assert!(ro.sign_publication(&[31; 20], "1").is_err());
    }
}
