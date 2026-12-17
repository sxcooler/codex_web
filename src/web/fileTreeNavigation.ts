import type {KeyboardEvent} from 'react';

export function moveFileTreeFocus(event:KeyboardEvent<HTMLElement>){
  const item=(event.target as HTMLElement).closest<HTMLElement>('[role=treeitem]');
  if(!item||event.defaultPrevented||!['ArrowDown','ArrowUp','ArrowRight','ArrowLeft','Home','End'].includes(event.key))return;
  const items=Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role=treeitem]'));
  const index=items.indexOf(item),level=Number(item.getAttribute('aria-level'));
  const expanded=item.getAttribute('aria-expanded');
  let target:HTMLElement|undefined;
  switch(event.key){
    case 'ArrowDown':target=items[index+1];break;
    case 'ArrowUp':target=items[index-1];break;
    case 'Home':target=items[0];break;
    case 'End':target=items.at(-1);break;
    case 'ArrowRight':
      if(expanded==='false')item.click();
      else if(Number(items[index+1]?.getAttribute('aria-level'))>level)target=items[index+1];
      break;
    case 'ArrowLeft':
      if(expanded==='true')item.click();
      else target=items.slice(0,index).reverse().find(row=>Number(row.getAttribute('aria-level'))<level);
      break;
  }
  event.preventDefault();
  target?.focus();
}
