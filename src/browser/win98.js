import {MachineDiskBuffer as DiskBuffer} from "../../build/disk/web/client.js";
import {compatibility, createMachine} from "./machine-factory.js";
import {captureMachineState, restoreMachineState, DEFAULT_CONFIG} from "./machine-state.js";
import { setupDisk } from "./disk-ui.js";
import {setupControlHelp} from "./ui-help.js";
import {hasOpenDialog} from "./ui-dialogs.js";
import { setupTouch, setupFullscreen } from "./vm-input.js";
import { setupDirectPointer } from "./direct-pointer.js";
import { setupControlIcons, setControlIcon } from "./control-icons.js";

const $ = id => document.getElementById(id);
const media = { cdrom: null, fda: null, fdb: null };
let emulator, diskName = "windows98.img", busy = false, muted = false;
let diskBlocked = false;
let directPreferred = false;
setupControlIcons();
setupControlHelp();
let diskController, machineAdapter, machineConfig = {...DEFAULT_CONFIG};
function relayState(state) {
    const labels={connecting:'Connecting Internet…',online:'Internet connected.',offline:'Internet disconnected. Reconnecting…',rejected:'Internet access rejected. Authorize your relay public key and retry.','identity-closed':'Internet disconnected.',closed:'Internet disconnected.'};
    $("relay-status").textContent=labels[state] || 'Internet disconnected.';
    $("relay-retry").hidden=!['offline','rejected'].includes(state);
}
$("relay-retry").onclick=()=>emulator?.network_adapter?.retry();
const relayOptions=()=>({relaySigner:diskController?.relaySigner(),
    onRelayState:(state,network)=>{
    if(!emulator || emulator.network_adapter===network)relayState(state);
}});
function status(message, error = false)
{
    const target = $("session").hidden ? $("welcome-status") : $("session-status");
    target.textContent = message;
    target.classList.toggle("error", error);
}

function syncMediaNames()
{
    for(const drive of Object.keys(media))
    {
        const present = drive === "cdrom" ? emulator.v86.cpu.devices.cdrom.has_disk() : emulator["get_disk_" + drive]();
        if(!present) media[drive] = null;
        else if(!media[drive]) media[drive] = drive === "cdrom" ? "CD" : "Floppy";
    }
}

function updateControls()
{
    document.querySelectorAll("button, input, select").forEach(element => {if(element.classList.contains("ui-info")||element.id==="disk-profiles-close")element.disabled=false;else if(!element.closest("#ui-confirm-dialog"))element.disabled = busy;});
    diskController?.syncControls(busy);
    // Leaving fullscreen must remain available during a pending operation.
    $("fullscreen").disabled = !screenView.expanded && busy;
    for(const id of ["touch-drag", "touch-right"]) $(id).disabled = busy || diskBlocked || !emulator?.is_running();
    if(busy || diskBlocked || !emulator?.is_running()) { touch.release(); direct.release(); }
    if(!busy && !diskBlocked && emulator && !screenView.expanded && directPreferred && !direct.enabled) direct.activate();
    $("direct-pointer").disabled = busy || diskBlocked || !emulator || screenView.expanded;
    $("direct-pointer").setAttribute("aria-checked", String(direct.enabled));
    $("vm-view").classList.toggle("direct-input", direct.enabled);
    if(!emulator) return;
    setControlIcon($("pause"), emulator.is_running() ? "pause" : "play", emulator.is_running() ? "Pause" : "Resume");
    setControlIcon($("mute"), "volume-x", muted ? "Unmute" : "Mute");
    $("mute").setAttribute("aria-pressed", String(muted));
    for(const drive of Object.keys(media))
    {
        $(drive + "-name").textContent = media[drive] || "Empty";

        const label = drive === "cdrom" ? "CD" : "floppy " + (drive === "fda" ? "A" : "B");
        setControlIcon($("insert-" + drive), media[drive] ? "eject" : drive === "cdrom" ? "disc" : "save",
            (media[drive] ? "Eject " : "Insert ") + label, media[drive] ? "Eject " + label + ": " + media[drive] : "Insert " + label);
        if(drive !== "cdrom") $("download-" + drive).disabled = busy || !media[drive];
    }
    if(diskBlocked) document.querySelectorAll("#controls button:not(.ui-info)").forEach(button => button.disabled = true);
}

async function action(message, work)
{
    if(busy || diskBlocked) return;
    busy = true;
    updateControls();
    status(message);
    try { await work(); }
    catch(error) { status(message.replace(/…$/, "") + ": " + (error.message || error), true); }
    finally { busy = false; updateControls(); if(emulator) focusScreen(); }
}

// Keep a strong DOM reference while the native panel is open, including in WebKit.
function pickFiles(multiple = false)
{
    return new Promise((resolve, reject) => {
        const input = document.createElement("input");
        input.type = "file";
        input.multiple = multiple;
        input.hidden = true;
        document.body.append(input);
        const finish = files => { input.remove(); resolve(files); };
        input.onchange = () => finish(Array.from(input.files));
        input.oncancel = () => finish([]);
        try { input.click(); }
        catch(error) { input.remove(); reject(error); }
    });
}

async function readDisk(file, drive)
{
    if(!file?.size) throw new Error("The file is empty. Choose a disk image.");
    const alignment = drive === "cdrom" ? 2048 : 512;
    if(drive === "cdrom" && file.size % alignment)
    {
        // Some ISO exports include an unaligned trailer (e.g. Nero metadata).
        // Discard only the partial final sector, and only outside a complete
        // ISO9660 volume. Never pad a truncated image or guess a raw CD layout.
        const end = file.size - file.size % alignment;
        const header = new Uint8Array(await file.slice(16 * alignment, 17 * alignment).arrayBuffer());
        if(header.length === alignment && header[0] === 1 && header[6] === 1 &&
            String.fromCharCode(...header.subarray(1, 6)) === "CD001")
        {
            const view = new DataView(header.buffer);
            const sectors = view.getUint32(80, true);
            if(sectors >= 17 && sectors === view.getUint32(84, false) &&
                view.getUint16(128, true) === alignment && view.getUint16(130, false) === alignment &&
                sectors * alignment <= end)
            {
                file = new File([file.slice(0, end)], file.name, { type: file.type, lastModified: file.lastModified });
            }
        }
    }
    if(file.size % alignment) throw new Error("The image size is invalid for this drive.");
    if(drive === "fda" || drive === "fdb")
    {
        if(![160, 180, 200, 320, 360, 400, 410, 420, 640, 720, 800, 820, 830, 880, 1040, 1120, 1200, 1440, 1476, 1494, 1600, 1680, 1722, 1743, 1760, 1840, 1920, 2880, 3120, 3200, 3520, 3840].includes(file.size / 1024))
            throw new Error("Choose a standard-size floppy image.");
    }
    // Match the existing frontend's snapshot representation and lazy-read threshold.
    // Reading small files ourselves also reports I/O errors and avoids set_*'s FileReader race.
    if(file.size < 256 * 1024 * 1024 || drive === "fda" || drive === "fdb")
        return { buffer: await file.arrayBuffer() };
    await file.slice(0, alignment).arrayBuffer();
    return { buffer: file, async: true };
}

function focusScreen()
{
    if(!emulator || busy || hasOpenDialog()) return;
    $("display").focus({ preventScroll: true });
    emulator.keyboard_set_enabled(true);
    emulator.speaker_adapter?.resume().catch(() => {});
}

function fitScreen()
{
    const display = $("display"), screen = $("screen_container");
    const canvas = $("vga"), text = $("screen");
    const graphical = getComputedStyle(canvas).display !== "none";
    const width = graphical ? canvas.width : text.offsetWidth;
    const height = graphical ? canvas.height : text.offsetHeight;
    if(!width || !height) return;
    const area = display.getBoundingClientRect();
    // The emulator owns pixel aspect correction; this page only fits its output.
    const aspect = emulator?.screen_get_aspect_ratio() || width / height;
    const visibleWidth = Math.min(area.width, area.height * aspect);
    const visibleHeight = visibleWidth / aspect;
    const scaleX = visibleWidth / width, scaleY = visibleHeight / height;
    if(graphical)
    {
        canvas.style.width = visibleWidth + "px";
        canvas.style.height = visibleHeight + "px";
        canvas.style.imageRendering = Number.isInteger(scaleX) && Number.isInteger(scaleY) ? "pixelated" : "";
    }
    // Replace the adapter's default text scale instead of applying it twice.
    if(!graphical)
    {
        text.style.transform = "";
        text.style.marginRight = "";
        text.style.marginBottom = "";
    }
    screen.style.transform = `translate(-50%, -50%) scale(${graphical ? 1 : scaleX}, ${graphical ? 1 : scaleY})`;
    // Center relative to the displayed screen dimensions.
    screen.style.transformOrigin = "center center";
}

function captureMouse()
{
    if(!screenView.expanded || direct.enabled || document.pointerLockElement || busy || diskBlocked || !emulator ||
        !$("display").requestPointerLock || matchMedia("(pointer: coarse)").matches) return;
    emulator.mouse_set_enabled(true);
    try
    {
        // Some browsers report completion only through pointerlockchange/error.
        const pending = $("display").requestPointerLock();
        pending?.catch(() => status("Could not capture the mouse. Click inside Windows to try again."));
    }
    catch { status("Could not capture the mouse. Click inside Windows to try again."); }
}

function fullscreen()
{
    return screenView.enter();
}

async function paused(work)
{
    const running = emulator.is_running();
    await emulator.stop();
    try { return await work(); }
    finally { if(running) emulator.run(); }
}

function datedName(name, extension)
{
    const stem = name.replace(/\.[^.]+$/, "");
    const date = new Date();
    const pad = n => String(n).padStart(2, "0");
    const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
    return `${stem}_${stamp}.${extension}`;
}

function download(blob, name)
{
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    // Downloads may begin after the click handler returns, especially in WebKit.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function diskBuffer(drive)
{
    return emulator.v86.cpu.devices.fdc.drives[drive === "fda" ? 0 : 1].buffer;
}

async function exportDisk(drive)
{
    await paused(async () => {
        const buffer = diskBuffer(drive);
        if(!buffer) throw new Error("The drive is empty.");
        const name = datedName(media[drive], "img");
        const blob = buffer.get_as_file ? buffer.get_as_file(name) :
            new Blob([await new Promise(resolve => buffer.get_buffer(resolve))]);
        download(blob, name);
    });
    status("Disk download prepared.");
}

async function start(diskAdapter, name, autoFullscreen = true)
{
    // Invoke fullscreen before the first asynchronous read loses user activation.
    $("session").hidden = false;
    const fullscreenAttempt = autoFullscreen ? fullscreen() : screenView.exit();
    try
    {
        status("Preparing Windows…");
        machineConfig = {...DEFAULT_CONFIG};
        machineAdapter = diskAdapter;
        emulator = await createMachine(diskAdapter, machineConfig, $("screen_container"),relayOptions());
        relayState(emulator.network_adapter?.status || 'identity-closed');
        diskName = name;
        $("disk-name").textContent = diskName;

        for(const drive of Object.keys(media)) media[drive] = null;
        syncMediaNames();
        emulator.add_listener("screen-set-size", fitScreen);
        emulator.add_listener("emulator-started", updateControls);
        emulator.add_listener("emulator-stopped", updateControls);
        emulator.run();
        await fullscreenAttempt;
        status("Encrypted disk: shut down Windows and save the full disk when you finish." +
            (!screenView.expanded ? " Fullscreen is available in the toolbar." : ""));
        fitScreen();
        // action() still owns the pending state until it returns.
        setTimeout(focusScreen, 0);
    }
    catch(error)
    {
        touch.release();
        if(emulator) { await emulator.destroy(); emulator = undefined; }
        await screenView.exit();
        $("session").hidden = true;
        throw error;
    }
}

function bind(id, message, work)
{
    $(id).addEventListener("click", () => action(message, work));
}

bind("pause", "", async () => {
    if(emulator.is_running()){manualPause=true;exportStopped=false;await emulator.stop();}else{manualPause=false;roundedMips=undefined;exportStopped=false;emulator.run();}
    status(emulator.is_running() ? "Windows is running." : "Machine paused.");
});
function cancelReset()
{
    delete $("reset").dataset.confirm;
    setControlIcon($("reset"), "rotate-cw", "Reset");
}
$("reset").addEventListener("mousedown", event => {
    // WebKit blurs even a focused button on mousedown. Keep the armed button
    // focused until its confirming click; other focus changes still cancel.
    if(event.button === 0 && $("reset").dataset.confirm === "true") event.preventDefault();
});
$("reset").addEventListener("click", () => {
    if(busy || diskBlocked || !emulator) return;
    if($("reset").dataset.confirm !== "true")
    {
        // WebKit does not focus buttons on click; explicitly retain this confirmation.
        $("reset").focus({preventScroll: true});
        $("reset").dataset.confirm = "true";
        setControlIcon($("reset"), "rotate-cw", "Confirm reset", "Reset Windows? Click again to confirm; unsaved work will be lost.");
        status("Click Reset again to confirm. Unsaved work will be lost.");
        return;
    }
    cancelReset();
    action("", async () => { emulator.restart(); status("Machine reset."); });
});
$("reset").addEventListener("blur", cancelReset);
window.addEventListener("blur", cancelReset);
document.addEventListener("keydown", event => {
    if(event.key === "Escape" && $("reset").dataset.confirm === "true") { cancelReset(); status("Reset cancelled."); }
});
bind("ctrlaltdel", "", async () => { emulator.keyboard_send_scancodes([0x1D, 0x38, 0x53, 0xD3, 0xB8, 0x9D]); });
bind("mute", "", async () => {
    muted = !muted;
    emulator.speaker_adapter?.mixer.set_volume(muted ? 0 : 1, undefined);
    if(!muted) await emulator.speaker_adapter?.resume();
    status(muted ? "Sound muted." : "Sound enabled.");
});
bind("screenshot", "Taking screenshot…", async () => {
    const image = emulator.screen_make_screenshot();
    if(!image) throw new Error("The display is not available yet.");
    const response = await fetch(image.src);
    download(await response.blob(), datedName(diskName, "png"));
    status("Screenshot prepared.");
});
for(const drive of Object.keys(media))
{
    bind("insert-" + drive, "Inserting media…", async () => {
        if(media[drive])
        {
            await paused(() => emulator["eject_" + drive]());
            media[drive] = null;
            status("Media ejected.");
            return;
        }
        const files = await pickFiles(drive === "cdrom");
        if(!files.length) { status(""); return; }
        const file = files[0];
        let disk;
        if(drive === "cdrom" && !(files.length === 1 && /\.(iso(9660|img)?|cdr|img)$/i.test(file.name)))
        {
            const { generate } = await import("../../slop86/src/iso9660.js");
            const contents = await Promise.all(files.map(async file => ({ name: file.name, contents: new Uint8Array(await file.arrayBuffer()) })));
            disk = { buffer: generate(contents).buffer };
        }
        else disk = await readDisk(file, drive);
        await paused(() => emulator["set_" + drive](disk));
        media[drive] = files.map(file => file.name).join(", ");
        status("Media inserted: " + media[drive]);
    });
    if(drive !== "cdrom") bind("download-" + drive, "Preparing download…", () => exportDisk(drive));
}
const direct = setupDirectPointer({
    display: $("display"),
    getSurface: () => $("vga").style.display === "none" ? $("screen") : $("vga"),
    getMachine: () => busy || diskBlocked ? null : emulator, focus: focusScreen,
});
const touch = setupTouch({
    display: $("display"), view: $("vm-view"), drag: $("touch-drag"), right: $("touch-right"),
    getMachine: () => busy || diskBlocked ? null : emulator, focus: focusScreen,
});
const screenView = setupFullscreen({
    view: $("vm-view"), toggleButton: $("fullscreen"), toolbar: $("view-controls"), fit: fitScreen, focus: focusScreen,
    status, release: () => { touch.release(); direct.release(); },
    change(expanded) {
        if(expanded) {
            direct.deactivate();
            // Request lock before native fullscreen consumes the user gesture.
            captureMouse();
        }
        else if(document.pointerLockElement) document.exitPointerLock();
        updateControls();
    },
});
$("direct-pointer").onclick = () => {
    touch.release();
    directPreferred = !directPreferred;
    if(!directPreferred) direct.deactivate();
    updateControls();
    status(direct.enabled ? "Direct pointer enabled." : "Direct pointer disabled.");
    focusScreen();
};
$("display").addEventListener("pointerdown", event => {
    if(!direct.enabled && event.pointerType === "mouse") { focusScreen(); captureMouse(); }
});
document.addEventListener("focusin", event => {
    if(emulator) emulator.keyboard_set_enabled($("display").contains(event.target));
});
document.addEventListener("pointerlockchange", () => {
    // A delayed lock request must never capture the pointer after leaving fullscreen.
    if((!screenView.expanded || hasOpenDialog()) && document.pointerLockElement) { document.exitPointerLock(); return; }
    updateControls();
    focusScreen();
    status(document.pointerLockElement ? "Mouse captured. Press Esc to release it." : "Mouse released.");
});
document.addEventListener("pointerlockerror", () => status("Could not capture the mouse."));
document.addEventListener('my98:modalchange',()=>{
    if(hasOpenDialog()){touch.release();direct.release();if(document.pointerLockElement)document.exitPointerLock();emulator?.keyboard_set_enabled(false);}
});
new ResizeObserver(fitScreen).observe($("display"));
window.addEventListener("resize", fitScreen);
let lastCount = 0, lastTime = performance.now(), lastMipsMachine, roundedMips, manualPause=false, exportStopped=false;
setInterval(() => {
    const now = performance.now();
    const count = emulator?.get_instruction_counter() || 0;
    const valid=emulator===lastMipsMachine&&count>=lastCount;
    const mips = Math.max(0, (count - lastCount) / ((now - lastTime) * 1000));
    roundedMips=valid?mips.toFixed(1):undefined;lastMipsMachine=emulator;
    if(emulator?.is_running())exportStopped=false;
    $("ips").textContent = (roundedMips??"…") + " MIPS";
    diskController?.syncControls(busy);
    lastCount = count;
    lastTime = now;
}, 1000);


diskController = setupDisk({
    pickFiles, download,
    diskQuiescent:()=>!emulator||!manualPause&&(exportStopped||emulator.is_running()&&lastMipsMachine===emulator&&roundedMips==="0.0"),
    async stopForExport() {
        if(emulator) {
            if(manualPause||!exportStopped&&(!emulator.is_running()||lastMipsMachine!==emulator||roundedMips!=="0.0"))throw new Error("Shut Windows down and wait for 0.0 MIPS.");
            await emulator.stop();exportStopped=true;
        }
    },
    busy: () => busy,
    hasSession: () => !!emulator,
    setBusy(value) { busy = value; updateControls(); },
    async captureState(disk, signal) {
        return captureMachineState({machine:emulator,adapter:machineAdapter,disk,config:machineConfig,compatibility:await compatibility(),signal});
    },
    async restoreState(disk, input, signal, {analyze=false}={}) {
        const previous=emulator, previousAdapter=machineAdapter;
        const container=document.createElement("div");
        container.innerHTML="<div></div><canvas></canvas>";
        try {
            const restored=await restoreMachineState({disk,input,signal,
                current:previous ? {machine:previous,adapter:previousAdapter} : null,
                compatibility:await compatibility(),
                createMachine:(adapter,config)=>createMachine(adapter,config,container,relayOptions()),
                onDiskError:async error=>{diskBlocked=true;if(emulator)await emulator.stop();status(error.message,true);updateControls();},
            });
            directPreferred=false;direct.deactivate();touch.release();
            if(previous)await previous.destroy().catch(()=>{});
            previousAdapter?.dispose();
            const text=container.querySelector("div"), canvas=container.querySelector("canvas");
            text.id="screen";canvas.id="vga";
            $("screen_container").replaceChildren(text,canvas);
            emulator=restored.machine;machineAdapter=restored.adapter;machineConfig=restored.config;manualPause=false;exportStopped=false;roundedMips=undefined;
            relayState(emulator.network_adapter?.status || 'identity-closed');
            diskBlocked=false;$("session").hidden=false;
            for(const drive of Object.keys(media))media[drive]=null;
            diskName="Restored state";$("disk-name").textContent=diskName;
            emulator.add_listener("screen-set-size",fitScreen);
            emulator.add_listener("emulator-started",updateControls);
            emulator.add_listener("emulator-stopped",updateControls);
            if(analyze)await disk.startLoadAnalysis({origin:'restored'});
            await disk.setLoadPrefetch({origin:'restored',scope:analyze?'disk':'auto'});
            if(restored.running || analyze)emulator.run();
            fitScreen();status("State restored.");
            return restored;
        } finally {container.remove();}
    },
    async preparePublicationUpdate(disk, mode, signal) {
        const container=document.createElement('div');container.innerHTML='<div></div><canvas></canvas>';
        const check=()=>{if(signal.aborted)throw Object.assign(new Error('Publication update cancelled'),{code:'CANCELLED'});};
        let machine,adapter;
        const onDiskError=async error=>{if(machine&&emulator===machine){diskBlocked=true;await machine.stop();status(error.message,true);updateControls();}};
        try {
            let result;
            if(mode==='resume') {
                result=await restoreMachineState({disk,input:{publication:true},compatibility:await compatibility(),signal,onDiskError,
                    createMachine:(value,config)=>createMachine(value,config,container,relayOptions())});
                machine=result.machine;adapter=result.adapter;
                await disk.setLoadPrefetch({origin:'restored',scope:'auto'});
            } else {
                await disk.setLoadPrefetch({origin:'boot',scope:'auto'});await disk.read(0,512);check();
                const description=await disk.describe();adapter=new DiskBuffer(disk,description.size,onDiskError,description.disks?.hdb);
                machine=await createMachine(adapter,{...DEFAULT_CONFIG},container,relayOptions());
                result={machine,adapter,config:{...DEFAULT_CONFIG},running:true,description};
            }
            check();await adapter.drain();return {...result,container,mode};
        } catch(error) {await machine?.destroy().catch(()=>{});adapter?.dispose();container.remove();throw error;}
    },
    async pausePublicationUpdate() {
        const previous={machine:emulator,running:!!emulator?.is_running()};
        try {if(emulator)await emulator.stop();await machineAdapter?.drain();return previous;}
        catch(error){if(previous.running&&!machineAdapter?.failed)previous.machine.run();throw error;}
    },
    async resumePublicationUpdate(previous) {if(previous.running&&previous.machine===emulator&&!machineAdapter?.failed)emulator.run();},
    async discardPublicationUpdate(value) {await value.machine.destroy().catch(()=>{});value.adapter.dispose();value.container.remove();},
    async installPublicationUpdate(value) {
        directPreferred=false;direct.deactivate();touch.release();
        const previous=emulator;machineAdapter?.dispose();await previous?.destroy().catch(()=>{});
        const text=value.container.querySelector('div'),canvas=value.container.querySelector('canvas');text.id='screen';canvas.id='vga';
        $('screen_container').replaceChildren(text,canvas);value.container.remove();
        emulator=value.machine;machineAdapter=value.adapter;machineConfig=value.config;
        manualPause=false;exportStopped=false;roundedMips=undefined;diskBlocked=false;$('session').hidden=false;
        relayState(emulator.network_adapter?.status||'identity-closed');
        for(const drive of Object.keys(media))media[drive]=null;syncMediaNames();
        diskName=value.mode==='resume'?'Restored state':'Encrypted disk';$('disk-name').textContent=diskName;
        emulator.add_listener('screen-set-size',fitScreen);emulator.add_listener('emulator-started',updateControls);emulator.add_listener('emulator-stopped',updateControls);
        if(value.running)emulator.run();fitScreen();status('Latest publication opened.');
    },
    async stop() { if(emulator) await emulator.stop(); },
    async boot(adapter, name, {autoFullscreen = true} = {}) {
        directPreferred = false;
        direct.deactivate();
        touch.release();
        if(emulator) { await emulator.destroy(); emulator = undefined; }
        diskBlocked = false;
        manualPause=false;exportStopped=false;roundedMips=undefined;
        await start(adapter, name, autoFullscreen);
    },
    async close() {
        directPreferred = false;
        direct.deactivate();
        touch.release();
        await screenView.exit();
        if(emulator) { await emulator.destroy(); emulator = undefined; }
        diskBlocked = false;
        $("session").hidden = true;
        updateControls();
    },
    async resume() {
        diskBlocked = false;
        if(emulator) emulator.run();
        status("Disk access restored. Windows retains its RAM and writes.");
        updateControls();
    },
    async fail(error) {
        diskBlocked = true;
        if(emulator) await emulator.stop();
        status("Encrypted disk stopped: " + error.message, true);
        updateControls();
    },
});
updateControls();
