/** Availability of disk actions, independent of the DOM. */
export function diskControls({busy, working, client, state, active, adapter, analyzing, prepared, capturing, stateAbort, quiescent=true, seeding=false,selectedState=state,selectedSlot="hda"}) {
    const locked = busy || working;
    const open = !!state;
    const selectedOpen=!!selectedState,editableSecond=selectedSlot==="hdb"&&!state?.readOnly;
    const remote = !!state?.remote;
    const readOnly=!!state?.readOnly;
    const publishedState = !!state?.remote?.stateInfoHash;
    const failed = !!adapter?.failed;
    const stateInProgress = !!stateAbort;
    // Availability excludes transient locks so an operation does not erase its controls.
    const unavailable = {
        empty: open&&!editableSecond,
        'empty-size': open&&!editableSecond,
        'empty-submit': open&&!editableSecond,
        'empty-cancel': open&&!editableSecond,
        create: readOnly || analyzing,
        open: readOnly || analyzing,
        'relay-key': readOnly,
        boot: !open || active || failed,
        publish: readOnly || !selectedOpen || analyzing || seeding,
        'publish-file': readOnly || analyzing || seeding,
        'publish-raw': readOnly || analyzing || seeding,
        'download-raw': !selectedOpen || analyzing,
        download: !selectedOpen || analyzing,
        discard: !selectedOpen || analyzing,
        verify: !selectedOpen || analyzing,
        'clear-cache': !open || analyzing,
        'resume-state': !publishedState || active || analyzing || failed,
        analyze: (!analyzing && (!remote || failed)),
        'analyze-boot': !remote || !!state?.dirty_bytes || analyzing,
        'analyze-resume': !publishedState || analyzing,
        'analyze-file': !remote || analyzing,
        retry: !prepared || !selectedOpen || analyzing,
        resume: !failed,
        'load-state': !open || analyzing,
        'save-state': readOnly || !active || analyzing || failed,
        'publish-state': readOnly || !remote || !active || analyzing || failed,
        'publish-state-file': readOnly || !remote || analyzing,
        'remove-state': readOnly || !remote || analyzing,
        profiles: readOnly || !remote || analyzing,
        'cancel-state': false,
        'remove-disk': !editableSecond||!selectedOpen||analyzing,
        'save-disks': readOnly||!state?.disks?.hdb||analyzing,
        cancel: !capturing && !stateInProgress,
    };
    const disabled=Object.fromEntries(Object.entries(unavailable).map(([id,value])=>[id,locked||value]));
    for(const key of ["publish","publish-file","publish-raw","download","download-raw","remove-disk","save-disks","open","create","empty","empty-size","empty-submit"])disabled[key] ||= !quiescent;
    disabled.cancel=unavailable.cancel;
    disabled['cancel-state']=false;
    return {
        authenticated: !!client,
        hideEmptyForm: !client || open&&!editableSecond,
        analyzing,
        showRetry: failed,
        showCancel: capturing || stateInProgress,
        showStateCancel: stateInProgress,
        hidden: unavailable,
        disabled,
    };
}
