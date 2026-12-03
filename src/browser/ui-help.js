const helpers = new Set();
let touchInput = false;
const closeOthers = current => {for(const helper of helpers)if(helper !== current)helper.close();};

function placeHelp(button, content) {
    const rect = button.getBoundingClientRect();
    const viewport = window.visualViewport;
    const x = viewport?.offsetLeft || 0, y = viewport?.offsetTop || 0;
    const width = viewport?.width || innerWidth, height = viewport?.height || innerHeight;
    content.style.maxWidth = Math.max(0, width-16)+'px';
    content.style.maxHeight = Math.max(0, height-16)+'px';
    const left = Math.max(x+8, Math.min(rect.left, x+width-content.offsetWidth-8));
    const top = rect.bottom+8+content.offsetHeight <= y+height-8 ? rect.bottom+8 : Math.max(y+8, rect.top-content.offsetHeight-8);
    content.style.left = left+'px';content.style.top = top+'px';
}

/** Action help extends Basecoat's popover surface without its click-toggle controller. */
export function addControlTooltip(button, {text = () => button.dataset.help, when = () => true} = {}) {
    const control = button.tagName === 'BUTTON';
    const anchor = control ? document.createElement('span') : button;
    if(control) {
        anchor.id = button.id+'-anchor';anchor.className = 'ui-control';
        button.before(anchor);anchor.append(button);
    }
    const layer = document.createElement('span');
    layer.className = 'popover ui-help ui-tooltip-layer';
    // We reuse the complete Basecoat surface, but actions must never get its click handler.
    layer.dataset.popoverInitialized = 'true';
    const content = document.createElement('span');
    content.id = button.id+'-tooltip';content.className = 'ui-help-content';content.dataset.popover = '';
    content.setAttribute('role','tooltip');content.setAttribute('aria-hidden','true');
    layer.append(content);document.body.append(layer);
    const descriptions = new Set((button.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
    descriptions.add(content.id);button.setAttribute('aria-describedby',[...descriptions].join(' '));
    let hoverTimer, closeTimer, pressTimer, press, pinned = false, over = false, overContent = false, suppressed = false;
    let swallowClick = false;
    const opened = () => content.getAttribute('aria-hidden') === 'false';
    const refresh = () => {content.textContent = typeof text === 'function' ? text() : text;};
    const cancelPress = () => {clearTimeout(pressTimer);press = undefined;};
    function close() {
        clearTimeout(hoverTimer);clearTimeout(closeTimer);cancelPress();pinned = false;
        content.setAttribute('aria-hidden','true');
    }
    function show() {
        clearTimeout(closeTimer);
        if(suppressed || !when() || !anchor.getClientRects().length || !anchor.getBoundingClientRect().width) return;
        closeOthers(helper);refresh();
        const host = document.fullscreenElement || document.webkitFullscreenElement || button.closest('#vm-view.expanded') || document.body;
        if(layer.parentNode !== host)host.append(layer);
        content.setAttribute('aria-hidden','false');placeHelp(anchor,content);
    }
    const focused = () => !touchInput && anchor.contains(document.activeElement) && document.activeElement.matches(':focus-visible');
    const leave = () => {
        clearTimeout(hoverTimer);
        if(!pinned && !over && !overContent && !focused())closeTimer = setTimeout(close,120);
    };
    anchor.addEventListener('pointerenter',event => {
        if(event.pointerType !== 'mouse')return;
        over = true;suppressed = false;clearTimeout(closeTimer);hoverTimer = setTimeout(show,300);
    });
    anchor.addEventListener('pointerleave',event => {if(event.pointerType === 'mouse'){over = false;leave();}});
    content.addEventListener('pointerenter',() => {overContent = true;clearTimeout(closeTimer);});
    content.addEventListener('pointerleave',() => {overContent = false;leave();});
    anchor.addEventListener('focusin',() => {if(focused()){suppressed = false;show();}});
    anchor.addEventListener('focusout',() => queueMicrotask(leave));
    anchor.addEventListener('pointerdown',event => {
        swallowClick = false;
        if(event.pointerType !== 'touch' && event.pointerType !== 'pen')return;
        if(!event.isPrimary)return;
        swallowClick = false;suppressed = false;
        press = {id:event.pointerId,x:event.clientX,y:event.clientY};
        pressTimer = setTimeout(() => {
            if(!press)return;
            press = undefined;pinned = true;swallowClick = true;show();
        },500);
    },true);
    document.addEventListener('pointermove',event => {
        if(press?.id === event.pointerId && Math.hypot(event.clientX-press.x,event.clientY-press.y)>8)cancelPress();
    },true);
    document.addEventListener('pointerup',event => {
        if(press?.id === event.pointerId)cancelPress();
        if(swallowClick && anchor.contains(event.target)){event.preventDefault();event.stopImmediatePropagation();}
    },true);
    document.addEventListener('pointercancel',cancelPress,true);
    anchor.addEventListener('lostpointercapture',cancelPress);
    anchor.addEventListener('contextmenu',event => {if(touchInput)event.preventDefault();});
    anchor.addEventListener('click',event => {
        if(swallowClick){swallowClick = false;event.preventDefault();event.stopImmediatePropagation();}
        else close();
    },true);
    function update() {
        refresh();
        if(control) {
            anchor.hidden = button.hidden;
            anchor.classList.toggle('touch-control',button.classList.contains('touch-control'));
            anchor.tabIndex = button.disabled ? 0 : -1;
            if(button.disabled) {
                anchor.setAttribute('role','group');anchor.setAttribute('aria-label',button.getAttribute('aria-label'));
                anchor.setAttribute('aria-disabled','true');anchor.setAttribute('aria-describedby',content.id);
            } else {anchor.removeAttribute('role');anchor.removeAttribute('aria-label');anchor.removeAttribute('aria-disabled');anchor.removeAttribute('aria-describedby');}
        } else anchor.tabIndex = when() ? 0 : -1;
        if(!when() || anchor.hidden || !anchor.getBoundingClientRect().width)close();
        else if(opened())placeHelp(anchor,content);
    }
    const helper = {opened, contains:target=>anchor.contains(target)||content.contains(target), update, close,
        cancelPress, escape(){suppressed = true;close();}, button};
    helpers.add(helper);
    new MutationObserver(update).observe(button,{attributes:true,attributeFilter:['disabled','hidden','class','data-help','aria-label'],childList:true,subtree:true,characterData:true});
    update();return helper;
}

/** Basecoat owns the click toggle and mutual exclusion; transient help dismisses without moving focus. */
export function addHelp(label, {id, text, button, content}) {
    const wrapper = button?.parentElement || document.createElement('span');
    wrapper.classList.add('popover', 'ui-help');
    if(!button) {
        button = document.createElement('button');
        button.type = 'button';button.className = 'btn ui-info';button.dataset.variant = 'ghost';button.textContent = 'i';
        content = document.createElement('span');
        wrapper.append(button, content);label.after(wrapper);
    }
    button.id ||= id+'-info';content.id ||= id+'-help';
    button.classList.add('ui-info');button.disabled=false;button.setAttribute('aria-label', 'About '+id.replaceAll('-', ' '));
    button.setAttribute('aria-controls', content.id);button.setAttribute('aria-describedby', content.id);button.setAttribute('aria-expanded', 'false');
    content.classList.add('ui-help-content');content.dataset.popover = '';content.hidden = false;
    content.setAttribute('role','tooltip');content.setAttribute('aria-hidden','true');
    let automatic = false, pinned = false, hovering = false, suppressed = false;
    const opened = () => button.getAttribute('aria-expanded') === 'true';
    const refresh = () => {content.textContent = typeof text === 'function' ? text() : text;};
    function position() {
        if(!opened()) return;
        placeHelp(button,content);
    }
    function setOpen(value) {
        if(value === opened() || value && suppressed) return;
        if(!value) {
            button.setAttribute('aria-expanded','false');content.setAttribute('aria-hidden','true');
            return;
        }
        closeOthers(helper);refresh();automatic = true;
        try {button.click();} finally {automatic = false;}
        position();
    }
    button.addEventListener('click', event => {
        if(automatic) return;
        suppressed = false;refresh();
        if(opened()) {
            if(!pinned) pinned = true;
            else {pinned = false;suppressed = true;setOpen(false);}
            event.stopImmediatePropagation();return;
        }
        pinned = true;
    }, true);
    wrapper.addEventListener('mouseenter', () => {hovering = true;suppressed = false;setOpen(true);});
    wrapper.addEventListener('mouseleave', () => {hovering = false;if(!pinned && !wrapper.contains(document.activeElement)) setOpen(false);});
    wrapper.addEventListener('focusin', () => {suppressed = false;refresh();setOpen(true);});
    wrapper.addEventListener('focusout', () => queueMicrotask(() => {
        if(!wrapper.contains(document.activeElement)) {suppressed = false;if(!hovering && !pinned)setOpen(false);}
    }));
    new MutationObserver(() => {if(opened()){refresh();position();}else pinned = false;})
        .observe(button,{attributes:true,attributeFilter:['aria-expanded']});
    const helper = {opened, contains:target=>wrapper.contains(target), update(){refresh();position();}, close(){pinned = false;setOpen(false);}, escape(){pinned=false;suppressed=true;setOpen(false);}};
    helpers.add(helper);refresh();window.basecoat.init('popover');
    return helper;
}

document.addEventListener('keydown',event=>{
    touchInput = false;
    if(event.key !== 'Escape')return;
    const current = [...helpers].find(helper=>helper.opened());
    if(!current)return;
    current.escape();event.preventDefault();
    // Reset's own Escape listener must cancel its armed confirmation in the same keypress.
    if(document.getElementById('reset')?.dataset.confirm !== 'true')event.stopImmediatePropagation();
},true);
const dismissOutside = event => {for(const helper of helpers)if(!helper.contains(event.target))helper.close();};
document.addEventListener('pointerdown',event=>{
    touchInput = event.pointerType === 'touch' || event.pointerType === 'pen';
    for(const helper of helpers)helper.cancelPress?.();
    if(touchInput)dismissOutside(event);
},true);
document.addEventListener('click',dismissOutside,true);
document.addEventListener('my98:controlchange', () => helpers.forEach(helper => helper.update()));
document.addEventListener('my98:modalchange', () => helpers.forEach(helper => helper.close()));
window.addEventListener('blur', () => helpers.forEach(helper => helper.close()));
window.addEventListener('resize', () => helpers.forEach(helper => helper.update()));
window.visualViewport?.addEventListener('resize', () => helpers.forEach(helper => helper.update()));
document.addEventListener('scroll', event => {
    for(const helper of helpers) {
        helper.cancelPress?.();
        if(!helper.contains(event.target))helper.close();else helper.update();
    }
},true);

export function setupControlHelp() {
    for(const button of document.querySelectorAll('button[data-help]'))addControlTooltip(button);
    const name = document.getElementById('disk-name');
    addControlTooltip(name,{text:() => name.textContent,when:() => name.scrollWidth > name.clientWidth});
    const progress = document.getElementById('disk-progress');
    addHelp(progress,{id:'disk-coverage',text:'Disk bytes available in this browser session. This measures coverage, not a permanent backup.'});
    const coverage = progress.nextElementSibling;
    const sync = () => {coverage.hidden = progress.hidden;};sync();
    new MutationObserver(sync).observe(progress,{attributes:true,attributeFilter:['hidden']});
}
