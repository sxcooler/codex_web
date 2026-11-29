import type {MessageSchema} from '../types.ts';
export const zh={
 'editor.edit':'编辑','editor.editPath':(path:string)=>'编辑 '+path,'editor.editWorkingCopy':(path:string)=>'编辑工作区文件 '+path,'editor.actions':(path:string)=>'文件操作 '+path,
 'editor.new':'新建','editor.createTitle':'新建文件或文件夹','editor.type':'类型','editor.file':'文件','editor.directory':'文件夹','editor.name':'名称','editor.create':'创建',
 'editor.rename':'重命名','editor.delete':'删除','editor.deleteTitle':'删除条目','editor.deleteNote':'将从磁盘删除此条目。仅可删除文件或空目录。',
 'editor.cancel':'取消','editor.save':'保存','editor.close':'结束','editor.label':'文件编辑器','editor.undo':'撤销','editor.redo':'重做','editor.find':'查找和替换',
 'editor.dirty':'未保存','editor.saved':'已保存','editor.loading':'正在打开编辑器…','editor.saving':'正在保存…','editor.working':'正在处理…',
 'editor.leaveTitle':'有未保存的更改','editor.keep':'继续编辑','editor.discard':'放弃更改','editor.saveLeave':'保存并离开','editor.saveSwitch':'保存并切换','editor.reload':'重新读取磁盘内容',
 'editor.draftsTitle':'有未保存的文件草稿','editor.detached':'原文件范围暂不可用，草稿已保留。','editor.reviewDraft':'查看未保存的文件草稿','editor.draftText':'草稿内容','editor.copyDraft':'复制草稿','editor.keepDraft':'保留草稿','editor.keepDraftContinue':'保留草稿并继续',
 'editor.conflict':'磁盘上的文件已被修改或删除。草稿已保留，可复制草稿或重新读取磁盘内容。',
 'editor.exists':'同名条目已存在。','editor.nonempty':'文件夹内仍有条目，无法删除。','editor.scope':'项目范围已变化，请重新打开文件。',
 'editor.unsupported':'此文件的编码、换行或内容不适合直接编辑，可继续预览。','editor.large':'文件超过编辑上限，可继续预览。',
 'editor.forbidden':'当前工作区不允许修改此路径。','editor.invalid':'请输入有效的单个名称。','editor.unavailable':'文件不可用，请刷新目录。',
 'editor.more':'更多操作','editor.projectFiles':'项目文件','editor.resizeTree':'调整项目文件树宽度'
};
export const en={
 'editor.edit':'Edit','editor.editPath':(path:string)=>'Edit '+path,'editor.editWorkingCopy':(path:string)=>'Edit working copy of '+path,'editor.actions':(path:string)=>'File actions for '+path,
 'editor.new':'New','editor.createTitle':'New file or folder','editor.type':'Type','editor.file':'File','editor.directory':'Folder','editor.name':'Name','editor.create':'Create',
 'editor.rename':'Rename','editor.delete':'Delete','editor.deleteTitle':'Delete item','editor.deleteNote':'This deletes the item from disk. Only files and empty folders can be deleted.',
 'editor.cancel':'Cancel','editor.save':'Save','editor.close':'Done','editor.label':'File editor','editor.undo':'Undo','editor.redo':'Redo','editor.find':'Find and replace',
 'editor.dirty':'Unsaved','editor.saved':'Saved','editor.loading':'Opening editor…','editor.saving':'Saving…','editor.working':'Working…',
 'editor.leaveTitle':'Unsaved changes','editor.keep':'Keep editing','editor.discard':'Discard changes','editor.saveLeave':'Save and leave','editor.saveSwitch':'Save and switch','editor.reload':'Reload from disk',
 'editor.draftsTitle':'Unsaved file drafts','editor.detached':'Your draft is kept while its workspace is unavailable.','editor.reviewDraft':'Review unsaved file drafts','editor.draftText':'Draft text','editor.copyDraft':'Copy draft','editor.keepDraft':'Keep draft','editor.keepDraftContinue':'Keep draft and continue',
 'editor.conflict':'The file on disk changed or was deleted. Your draft is available to copy or you can reload from disk.',
 'editor.exists':'An item with that name already exists.','editor.nonempty':'This folder still contains items.','editor.scope':'The workspace changed. Open the file again.',
 'editor.unsupported':'This encoding, line ending style, or file content is available for preview only.','editor.large':'This file exceeds the editor limit and can be previewed.',
 'editor.forbidden':'This workspace does not allow changes to this path.','editor.invalid':'Enter a valid single name.','editor.unavailable':'File unavailable. Refresh the directory.',
 'editor.more':'More actions','editor.projectFiles':'Project files','editor.resizeTree':'Resize project files'
} satisfies MessageSchema<typeof zh>;
