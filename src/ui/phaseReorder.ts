/** 整块排序：鼠标直接拖，触屏长按后拖；长按前移动仍滚动页面 / Whole-block reorder with touch long-press and normal pre-drag scrolling. */
export function bindPhaseReorder(container: HTMLElement,item: HTMLElement,handle: HTMLElement,index:number,axis:'x'|'y'|'grid',move:(from:number,to:number)=>void):void {
  let pointer:number|null=null,touch:number|null=null,target=index,active=false,startX=0,startY=0;
  const owner = handle.win;
  let timer:number|undefined;
  handle.addClass('rtt-phase-drag');handle.tabIndex=0;
  handle.setAttribute('aria-label','长按拖动排序；Alt + 方向键 / Hold to reorder; Alt + arrows');
  const blocked = (event: Event): boolean => {
    const path = event.composedPath();
    return Array.from(handle.querySelectorAll('input,textarea,select,button,a')).some(control => path.includes(control));
  };
  const clear=():void=>{owner.clearTimeout(timer);pointer=null;touch=null;active=false;container.removeClass('is-reordering');item.removeClass('is-dragging');container.querySelectorAll('.is-drop-target').forEach(el=>el.removeClass('is-drop-target'));};
  const begin=():void=>{active=true;target=index;container.addClass('is-reordering');item.addClass('is-dragging');};
  const locate=(x:number,y:number):void=>{
    let nearest=Infinity;
    const children = Array.from(container.children).filter(el => el.hasAttribute('data-reorder-index'));
    for(const child of children){const rect=child.getBoundingClientRect();const dx=x-(rect.left+rect.width/2),dy=y-(rect.top+rect.height/2);const distance=axis==='grid'?dx*dx+dy*dy:Math.abs(axis==='x'?dx:dy);if(distance<nearest){nearest=distance;target=Number(child.getAttribute('data-reorder-index'));}}
    for(const child of children)child.toggleClass('is-drop-target',target!==index&&Number(child.getAttribute('data-reorder-index'))===target);
  };
  const finish=():void=>{const destination=target,wasActive=active;clear();if(wasActive&&destination!==index)move(index,destination);};
  handle.addEventListener('pointerdown',event=>{if(event.pointerType==='touch'||event.button!==0||pointer!==null||blocked(event))return;pointer=event.pointerId;handle.setPointerCapture(pointer);begin();});
  handle.addEventListener('pointermove',event=>{if(event.pointerId===pointer&&active)locate(event.clientX,event.clientY);});
  handle.addEventListener('pointerup',event=>{if(event.pointerId===pointer)finish();});
  handle.addEventListener('pointercancel',event=>{if(event.pointerId===pointer)clear();});handle.addEventListener('lostpointercapture',event=>{if(event.pointerId===pointer)clear();});
  handle.addEventListener('touchstart',event=>{if(event.touches.length!==1){clear();return;}if(blocked(event))return;const point=event.touches[0];if(!point)return;touch=point.identifier;startX=point.clientX;startY=point.clientY;timer=owner.setTimeout(begin,420);},{passive:true});
  handle.addEventListener('touchmove',event=>{const point=Array.from(event.touches).find(p=>p.identifier===touch);if(!point)return;if(!active){if(Math.hypot(point.clientX-startX,point.clientY-startY)>8)clear();return;}event.preventDefault();locate(point.clientX,point.clientY);},{passive:false});
  handle.addEventListener('touchend',event=>{if(Array.from(event.changedTouches).some(p=>p.identifier===touch))finish();});
  handle.addEventListener('touchcancel',clear);
  handle.addEventListener('contextmenu',event=>{if(active)event.preventDefault();});
  handle.addEventListener('keydown',event=>{if(event.key==='Escape'){clear();return;}if(!event.altKey||event.target!==handle)return;const delta=['ArrowLeft','ArrowUp'].includes(event.key)?-1:['ArrowRight','ArrowDown'].includes(event.key)?1:0;const count=container.querySelectorAll('[data-reorder-index]').length;if(delta&&index+delta>=0&&index+delta<count){event.preventDefault();move(index,index+delta);}});
}
