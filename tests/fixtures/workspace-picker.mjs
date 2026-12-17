const q=value=>JSON.stringify(value);
export const pickerTrigger=(page,kind)=>page.locator('[data-next-turn-trigger='+q(kind)+']');
export const pickerDialog=page=>page.locator('.next-turn-dialog[open]');

export async function openWorkspaceModels(page){
  if(!await pickerDialog(page).locator('.next-turn-models').isVisible()){
    if(await pickerDialog(page).count())await page.keyboard.press('Escape');
    await page.locator('[data-next-turn-trigger="model"]:enabled').press('Enter');
  }
  return pickerDialog(page).locator('.next-turn-models');
}

export async function browseWorkspaceModel(page,agentId,modelId){
  const list=await openWorkspaceModels(page);
  const models=list.locator('[data-agent='+q(agentId)+']');
  const option=modelId===undefined?models.first():models.and(list.locator('[data-model='+q(modelId)+']'));
  const load=list.locator('[data-catalog='+q(agentId)+']');
  await option.or(load).first().waitFor();
  if(!await option.count()&&await load.count())await load.click();
  await option.waitFor();
  return option;
}

export async function chooseWorkspaceModel(page,agentId,modelId,effort){
  const option=await browseWorkspaceModel(page,agentId,modelId);
  const levels=await option.getAttribute('aria-haspopup')==='menu';
  await option.press('Enter');
  if(levels){
    const menu=pickerDialog(page).locator('.next-turn-efforts');
    const selected=effort===undefined?menu.locator('[data-effort]').first():menu.locator('[data-effort='+q(effort)+']');
    await selected.press('Enter');
  }
  await pickerDialog(page).waitFor({state:'hidden'});
}

export async function chooseWorkspaceEffort(page,effort){
  await page.locator('[data-next-turn-trigger="effort"]:enabled').press('Enter');
  await pickerDialog(page).locator('[data-effort='+q(effort)+']').press('Enter');
  await pickerDialog(page).waitFor({state:'hidden'});
}
