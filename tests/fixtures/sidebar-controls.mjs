// Drive the collapsed controls through the same buttons in both UI languages.
export const searchButton=page=>page.getByRole('button',{name:/^(搜索会话标题|Search conversation titles)$/});

export async function openSessionSearch(page){
  const button=searchButton(page);
  if(await button.getAttribute('aria-expanded')!=='true')await button.click();
  const input=page.getByRole('searchbox',{name:/^(搜索会话标题|Search conversation titles)$/});
  await input.waitFor();
  return input;
}

export async function withSessionFilters(page,action){
  const button=page.getByRole('button',{name:/^(筛选会话|Filter conversations)$/});
  await button.click();
  const filters=page.getByRole('group',{name:/^(筛选会话|Filter conversations)$/});
  await filters.waitFor();
  await action(filters);
  await button.click();
  await filters.waitFor({state:'hidden'});
}
