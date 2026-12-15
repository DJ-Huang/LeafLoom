import {WorkspaceHeading} from './workspace-heading';
import {Diagnostic} from './i18n';
import {t,useLocale} from './i18n';
import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {BookOpen,ChevronDown,ChevronRight,FileText,Table2,Folder,FolderOpen,MoreHorizontal,Plus,Search,X} from 'lucide-react';
import {api,affected,Change,OpenNote} from './api';
import {VirtualList} from './virtual';
const within=(path:string,parent:string)=>!parent||path===parent||path.startsWith(parent+'/');
export function selectedPath(path:string,includes:string[],excludes:string[]){const choices=[...includes.filter(p=>within(path,p)).map(p=>({depth:p.split('/').filter(Boolean).length,enabled:true})),...excludes.filter(p=>within(path,p)).map(p=>({depth:p.split('/').filter(Boolean).length,enabled:false}))];choices.sort((a,b)=>b.depth-a.depth||Number(a.enabled)-Number(b.enabled));return choices[0]?.enabled||false;}
type Entry={path:string,name:string,directory:boolean};
export function FolderView({path,onOpen,onFolder,onCreate,onCreateDesign,refresh,manage}:{path:string,onOpen:OpenNote,onFolder:(path:string)=>void,onCreate:()=>void,onCreateDesign?:(folder:string)=>void,refresh:number,manage:(action:string,path:string)=>void}){
 const locale=useLocale();
 const [term,setTerm]=useState('');
 const field=useRef<HTMLInputElement>(null);
 const [entries,setEntries]=useState<Entry[]>(),[error,setError]=useState(''),[retry,setRetry]=useState(0);
 useEffect(()=>{
  const controller=new AbortController();let generation=0;
  const load=async(force=false)=>{const request=++generation;try{const result=await api<Entry[]>('tree?path='+encodeURIComponent(path),undefined,undefined,{signal:controller.signal,force});if(!controller.signal.aborted&&request===generation){setEntries(result);setError('');}}catch(error){if(!controller.signal.aborted&&request===generation)setError((error as Error).message);}};
  void load(refresh>0||retry>0);
  const changed=(event:Event)=>{if(affected('tree?path='+encodeURIComponent(path),(event as CustomEvent<Change>).detail))void load(true);};
  window.addEventListener('vault-data-changed',changed);return()=>{controller.abort();window.removeEventListener('vault-data-changed',changed);};
 },[path,refresh,retry]);
 // Match only the current tree snapshot; typing never scans the vault.
 const query=term.trim().toLocaleLowerCase(locale);
 const view=useMemo(()=>query?entries?.filter(item=>item.name.toLocaleLowerCase(locale).includes(query)):entries,[entries,query,locale]);
 const folders=useMemo(()=>entries?.reduce((n,item)=>n+Number(item.directory),0)||0,[entries]);
 const clearFilter=()=>{setTerm('');field.current?.focus();};
 const visit=(item:Entry)=>item.directory?onFolder(item.path):onOpen(item.path);
 return <section className="folder-page"><WorkspaceHeading className="folder-heading" icon={<FolderOpen size={26} aria-hidden/>} title={path.split('/').pop()||t("知识库")}><div className="folder-actions"><button className="primary" onClick={onCreate}><Plus size={15} aria-hidden/>{t("新建笔记")}</button>{onCreateDesign&&<button onClick={()=>onCreateDesign(path)}>{t("在此新建设计项目")}</button>}</div></WorkspaceHeading>
  {error&&<div role="alert" className="error">{<Diagnostic message={error}/>} <button onClick={()=>setRetry(value=>value+1)}>{t("重试")}</button></div>}
  {entries&&view?<div className="folder-entries">
   {entries.length>0&&<div className="folder-filters">
    <label><Search size={16} aria-hidden/>
     <input ref={field} type="search" aria-label={t('ui.folderFilter')} placeholder={t('ui.folderFilter')}
       value={term} onChange={e=>setTerm(e.target.value)} onKeyDown={e=>{
        if(e.nativeEvent.isComposing)return;
        if(e.key==='Escape'&&term){e.preventDefault();clearFilter();}
        if(e.key==='Enter'&&view.length===1){e.preventDefault();visit(view[0]);}
       }}/>
    </label>
    <span role="status">{query?t('ui.folderHits',{matches:view.length,total:entries.length}):
      t('ui.folderSummary',{dirs:folders,files:entries.length-folders})}</span>
   </div>}
   {view.length?<VirtualList key={query?'filtered':'all'} items={view} itemKey={entry=>entry.path} estimate={48} render={entry=>
    <div className="folder-entry">
     <button className="folder-entry-link" title={entry.name} onClick={()=>visit(entry)}>
      {entry.directory?<Folder size={18}/>:entry.name.toLowerCase().endsWith('.base')?<Table2 size={18}/>:<FileText size={18}/>}
      <span dir="auto">{entry.name}</span>
      {entry.directory?<ChevronRight size={14}/>:entry.name.includes('.')&&
        <small aria-hidden>{entry.name.split('.').pop()?.toUpperCase().slice(0,12)}</small>}
     </button>
     <button className="icon-button" aria-label={t("管理 ")+entry.name} onClick={event=>{event.currentTarget.focus();manage('menu',entry.path);}}><MoreHorizontal size={16}/></button>
    </div>}/>:
    <div className="task-empty" role="status">
     <FolderOpen size={27} aria-hidden/><strong>{query?t('ui.noEntry'):t("此目录暂无文件。")}</strong>
     <p>{t(query?'ui.filterHint':'ui.emptyFolderHint')}</p>
     {query&&<button onClick={clearFilter}><X size={14}/>{t('ui.clearFilter')}</button>}
    </div>}
  </div>:!error&&<p role="status" className="subtle">{t("正在加载目录…")}</p>}
 </section>;
}
export function DirectoryTree({path='',depth=0,onOpen,onFolder,selected,refresh,manage,onScope,include=[],exclude=[],dirsOnly=false}:{path?:string,depth?:number,onOpen:OpenNote,onFolder:(path:string)=>void,selected:string,refresh:number,manage:(action:string,path:string,destination?:string)=>void,onScope?:(path:string,include:boolean)=>void,include?:string[],exclude?:string[],dirsOnly?:boolean}){
 useLocale();
 const [folders,setFolders]=useState<Record<string,Entry[]>>({}),[opened,setOpened]=useState<Set<string>>(new Set()),[error,setError]=useState('');
 const current=useRef({folders,opened});current.current={folders,opened};
 const controller=useRef<AbortController>(new AbortController());
 const load=useCallback(async(folder:string,force=false)=>{try{const entries=await api<Entry[]>('tree?path='+encodeURIComponent(folder),undefined,undefined,{signal:controller.current.signal,force});setFolders(value=>({...value,[folder]:entries}));setError('');}catch(error){if((error as Error).name!=='AbortError')setError((error as Error).message);}},[]);
 useEffect(()=>{controller.current=new AbortController();void load(path);const changed=(event:Event)=>{const change=(event as CustomEvent<Change>).detail;for(const folder of [path,...current.current.opened])if(affected('tree?path='+encodeURIComponent(folder),change))void load(folder,true);};window.addEventListener('vault-data-changed',changed);return()=>{controller.current.abort();window.removeEventListener('vault-data-changed',changed);};},[path,load]);
 useEffect(()=>{if(refresh){for(const folder of [path,...current.current.opened])void load(folder,true);}},[refresh,path,load]);
 const rows=useMemo(()=>{const out:{entry:Entry,depth:number}[]=[];const visit=(folder:string,level:number)=>{for(const entry of folders[folder]||[]){if(dirsOnly&&!entry.directory)continue;out.push({entry,depth:level});if(entry.directory&&opened.has(entry.path))visit(entry.path,level+1);}};visit(path,depth);return out;},[folders,opened,path,depth,dirsOnly]);
 if(!folders[path])return <p className="subtle indent">{error||t("正在加载…")}</p>;
 return <div className="directory-tree" role="tree">{error&&<p className="subtle">{<Diagnostic message={error}/>}</p>}<VirtualList items={rows} itemKey={row=>row.entry.path} estimate={31} render={({entry,depth:level},index)=><div role="treeitem" aria-level={level+1} aria-expanded={entry.directory?opened.has(entry.path):undefined} aria-selected={selected===entry.path} aria-posinset={index+1} aria-setsize={rows.length} className={'tree-row '+(selected===entry.path?'selected':'')} style={{paddingLeft:14+level*16}} tabIndex={-1} draggable={!dirsOnly} onDragStart={event=>event.dataTransfer.setData('application/x-vault-path',entry.path)} onDragOver={event=>{if(entry.directory)event.preventDefault();}} onDrop={event=>{event.preventDefault();const source=event.dataTransfer.getData('application/x-vault-path');if(source&&entry.directory)manage('move',source,entry.path+'/'+source.split('/').pop());}} onContextMenu={event=>{if(dirsOnly)return;event.preventDefault();event.currentTarget.focus();manage('menu',entry.path);}}>
 {dirsOnly&&onScope&&<input aria-label={t("索引 ")+entry.path} type="checkbox" checked={selectedPath(entry.path,include,exclude)} ref={element=>{if(element)element.indeterminate=[...include,...exclude].some(p=>p!==entry.path&&within(p,entry.path));}} onChange={event=>onScope(entry.path,event.target.checked)}/>}
 <button type="button" className="tree-label" onClick={()=>{if(entry.directory){setOpened(value=>{const next=new Set(value);if(next.has(entry.path))next.delete(entry.path);else next.add(entry.path);return next;});if(!folders[entry.path])void load(entry.path);onFolder(entry.path);}else onOpen(entry.path);}}>{entry.directory?(opened.has(entry.path)?<ChevronDown size={12}/>:<ChevronRight size={12}/>):<span className="arrow-space"/>}{entry.directory?(opened.has(entry.path)?<FolderOpen size={15}/>:<Folder size={15}/>):entry.path.endsWith('.base')?<Table2 size={15}/>: /\.(md|txt)$/.test(entry.path)?<FileText size={15}/>:<BookOpen size={15}/>}<span>{entry.name}</span></button>{!dirsOnly&&<button type="button" className="tree-more" aria-label={t("管理 ")+entry.name} onClick={event=>{event.currentTarget.focus();manage('menu',entry.path);}}><MoreHorizontal size={14}/></button>}</div>}/></div>;
}
