import {Diagnostic} from './i18n';
import {t,useLocale} from './i18n';
import React,{lazy,memo,Suspense,useCallback,useEffect,useId,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import {BookOpen,ClipboardCopy,Download,FileText,Code,Eye,Search,History,PanelRight,MessageCircle,Link2,MoreHorizontal,Maximize2,Minimize2,Undo2,Redo2} from 'lucide-react';
import {api,affected,Change,media,Note,OpenNote} from './api';
import {useApi} from './hooks';
import {Action,ActionMenu,LazyBoundary,FormDialog} from './ui';
import {VideoPlayer,AudioPlayer,PdfPreview} from './media';
import {HtmlPreview} from './html-preview';
import {VirtualList} from './virtual';
import {acceptDiskVersion,applyProperties,changeAnnotation,changeDocument,discardAiDraft,documentHistory,documentState,loadDocument,saveDocument,travelDocument} from './document-state';
import {addAiReference} from './ai-context';
import {MarkdownPreview} from './reader';
import {documentHeadings} from './rich-markdown';
import type {DocumentHeading} from './rich-markdown';
import {DocumentOutline} from './document-outline';
import {Annotation,AnnotationAction,AnnotationColor,AnnotationSelection,makeAnchor,resolveAnchor,selectedHighlights} from './annotations';
import {CommentsPanel} from './annotations-ui';
import {copyNoteImage,ImageCopyRequest} from './note-image-copy';
const LiveEditor=lazy(()=>import('./editor').then(module=>({default:module.LiveEditor})));
const RichEditor=lazy(()=>import('./rich-editor').then(module=>({default:module.RichEditor})));
const BaseViewer=lazy(()=>import('./base').then(module=>({default:module.BaseViewer})));
const name=(path:string)=>path.split('/').pop()||path;

function OriginalImage({path,root}:{path:string,root:string}){
 const [failed,setFailed]=useState(false);
 if(failed)return <div className="empty-state original-image-error" role="alert">
  <h3>{t('media.originalUnavailable')}</h3><p>{t('media.checkOriginal')}</p>
  <button onClick={()=>setFailed(false)}>{t('重试')}</button>
 </div>;
 return <img src={media(path,false,root)} alt={name(path)} decoding="async" onError={()=>setFailed(true)}/>;
}
function MediaFileView({path,ext,vaultRoot,active,viewKey,notify}:{path:string,ext:string,vaultRoot:string,active:boolean,viewKey:string,notify:(message:string)=>void}){
 useLocale();
 const image=/^(png|jpg|jpeg|webp|gif|svg|avif)$/.test(ext),copy=useRef(new ImageCopyRequest());
 useEffect(()=>()=>copy.current.cancel(),[path]);
 return <div className="media-view"><div className="media-heading"><h2>{name(path)}</h2><div className="toolbar-actions">{image&&<button type="button" className="button" onClick={()=>{notify(t('design.imageCopying'));void copy.current.run(signal=>copyNoteImage({target:path,url:media(path,false,vaultRoot),notePath:path,root:vaultRoot},signal)).then(done=>{if(done)notify(t('design.imageCopied'));}).catch(error=>notify((error as Error).message));}}><ClipboardCopy size={15}/> {" "}{t('design.copySourceImage')}</button>}<a className="button" href={media(path,true,vaultRoot)}><Download size={15}/> {" "}{t("下载原文件")}</a></div></div>{image?<OriginalImage path={path} root={vaultRoot} key={viewKey}/>:/^(mp4|webm|mov|m4v)$/.test(ext)?<VideoPlayer path={path} active={active} stateKey={viewKey}/>:/^(mp3|m4a|wav|ogg|flac)$/.test(ext)?<AudioPlayer path={path} active={active} stateKey={viewKey}/>:ext==='pdf'?active&&<PdfPreview className="pdf-view" path={path} root={vaultRoot} title={name(path)}/>:<div className="empty-state"><BookOpen size={40}/><h2>{t("文件已保存在本地")}</h2><p>{t("此格式可下载后使用对应程序打开。")}</p></div>}</div>;
}
function Properties({note,onUpdate,notify}:{note:Note,onUpdate:(note:Note)=>void,notify:(message:string)=>void}){
 useLocale();
 const [editing,setEditing]=useState<{key:string,value:string}|undefined>();
 const edit=(key:string)=>setEditing({key,value:typeof note.metadata[key]==='object'?JSON.stringify(note.metadata[key]):String(note.metadata[key]??'')});
 return <><div className="property-list">{Object.entries(note.metadata).map(([key,value])=><button key={key} className="property" onClick={()=>edit(key)}><span>{key}</span><strong>{Array.isArray(value)?value.join(' · '):typeof value==='object'?JSON.stringify(value):String(value)}</strong></button>)}<button className="text-link" onClick={()=>setEditing({key:'',value:''})}>{t("＋ 添加属性")}</button></div>
 {editing&&<FormDialog title={editing.key?t("修改属性"):t("添加属性")} fields={[{name:'key',label:t("属性名称"),value:editing.key,required:true},{name:'value',label:t("属性值"),value:editing.value,multiline:true}]} description={t("文本可直接输入；列表、布尔值与对象可使用 JSON 格式。")} onClose={()=>setEditing(undefined)} onSubmit={async values=>{const key=values.key.trim();if(!key)throw new Error(t("请输入属性名称"));let value:any=values.value;try{value=JSON.parse(values.value);}catch{}const updated=await api('properties',{path:note.path,root:note.root,updates:{[key]:value},etag:note.etag},'PATCH');onUpdate(updated);}}/>}</>;
}
export const DocumentPane=memo(function DocumentPane({path,vaultRoot,onOpen,notify,onRecord,active=true,wide=false,onWidthChange}:{path:string,vaultRoot:string,onOpen:OpenNote,notify:(message:string)=>void,onRecord:(kind:string,path?:string)=>void,active?:boolean,wide?:boolean,onWidthChange?:()=>void}){
 useLocale();
 const session=useMemo(()=>documentState(vaultRoot,path),[vaultRoot,path]);
 useSyncExternalStore(useCallback(fn=>{session.listeners.add(fn);return()=>{session.listeners.delete(fn);};},[session]),()=>session.version);
 const ext=(path.split('.').pop()||'').toLowerCase(),isHtml=ext==='html'||ext==='htm';
 const textFile=['md','txt','base','html','htm','json','yaml','yml','toml','csv','srt','vtt','py','js','ts','css','log'].includes(ext);
 const viewKey='view:'+vaultRoot+'\n'+path;
 const body=useRef<HTMLDivElement>(null),outlineToggle=useRef<HTMLButtonElement>(null),outlineId=useId();
 const [outlinePreference,setOutlinePreference]=useState<boolean|null>(()=>{const value=sessionStorage.getItem(viewKey+':outline');return value===null?null:value==='true';});
 const [compactOutline,setCompactOutline]=useState(()=>window.innerWidth<1100);
 const outlineVisible=ext==='md'&&(outlinePreference??!compactOutline);
 const [currentHeading,setCurrentHeading]=useState<number>();
 const pendingOutlineJump=useRef<DocumentHeading|undefined>(undefined);
 const [mode,setMode]=useState<'live'|'source'|'read'>(()=>{const editing=sessionStorage.getItem('edit:'+path),stored=sessionStorage.getItem(viewKey+':mode');if(editing)sessionStorage.removeItem('edit:'+path);if(ext==='md')return stored==='source'&&!editing?'source':'live';if(editing)return 'source';return (stored as 'live'|'source'|'read')||'read';});
 const [side,setSide]=useState(()=>sessionStorage.getItem(viewKey+':side')==='true'),[more,setMore]=useState(false),[find,setFind]=useState(false),[search,setSearch]=useState(''),[match,setMatch]=useState(0);
 const [commentsOpen,setCommentsOpen]=useState(false),[annotations,setAnnotations]=useState<Annotation[]>([]);
 const [selectedAnnotation,setSelectedAnnotation]=useState<string>(),[annotationDraft,setAnnotationDraft]=useState<{range:AnnotationSelection|null,exact?:string}|null>(null);
 const [,setResourceVersion]=useState(0);
 const visible=useRef(active);visible.current=active;
 const moreAnchor=useRef<HTMLElement|null>(null);
 const [selectionMenu,setSelectionMenu]=useState<{x:number,y:number,text:string,range?:AnnotationSelection,image?:{target:string,url:string}}>();
 const imageCopy=useRef(new ImageCopyRequest());
 useEffect(()=>{if(!selectionMenu)return;const close=()=>setSelectionMenu(undefined);window.addEventListener('pointerdown',close);window.addEventListener('scroll',close,true);const key=(e:KeyboardEvent)=>{if(e.key==='Escape')close();};window.addEventListener('keydown',key);return()=>{window.removeEventListener('pointerdown',close);window.removeEventListener('scroll',close,true);window.removeEventListener('keydown',key);};},[selectionMenu]);
 const area=useRef<HTMLDivElement>(null),editor=useRef<any>(null),restored=useRef(false),pendingAnchor=useRef('');
 const {data:related}=useApi('related?path='+encodeURIComponent(path),[],active&&side&&textFile&&ext!=='base');
 const text=session.text,note=session.note;
 useEffect(()=>{
  if(!active||ext!=='md'||!note)return;
  const controller=new AbortController();
  void api<{annotations:Annotation[]}>('annotations?root='+encodeURIComponent(vaultRoot)+'&path='+encodeURIComponent(path),undefined,undefined,{signal:controller.signal,force:true})
   .then(value=>{if(!controller.signal.aborted)setAnnotations(value.annotations);})
   .catch(error=>{if(!controller.signal.aborted&&error.name!=='AbortError')notify(t('读取评论失败')+': '+error.message);});
  return()=>controller.abort();
 },[active,ext,vaultRoot,path,note?.etag,session.annotationVersion]);
 useEffect(()=>{setAnnotations([]);setCommentsOpen(false);setAnnotationDraft(null);setSelectedAnnotation(undefined);},[viewKey]);
 const annotationWrite=(endpoint:string,body:Record<string,unknown>,method='POST')=>changeAnnotation(session,endpoint,body,method);
 const stableNote=async()=>{
  if(session.manualSave)throw new Error(t('AI 草稿尚未保存，请先手动保存正文'));
  if(session.dirty)await saveDocument(session);
  if(session.dirty||!session.note)throw new Error(t('请先保存正文后再创建标注'));
  return session.note.etag;
 };
 const openAnnotation=(id:string)=>{
  setSelectedAnnotation(id);setCommentsOpen(true);setSide(false);
  requestAnimationFrame(()=>document.querySelector('[data-annotation-card="'+id+'"]')?.scrollIntoView({block:'nearest'}));
 };
 const requestAnnotation=(kind:AnnotationAction,color:AnnotationColor|undefined,range:AnnotationSelection)=>{
  if(kind==='comment'){
   setAnnotationDraft({range,exact:session.text.slice(range.from,range.to)});setCommentsOpen(true);setSide(false);return;
  }
  if(kind==='clear-highlight'){
   const source=session.text;
   void (async()=>{
    const etag=await stableNote();
    const latest=await api<{annotations:Annotation[]}>('annotations?root='+encodeURIComponent(vaultRoot)+'&path='+encodeURIComponent(path),undefined,undefined,{force:true});
    if(session.text!==source)throw new Error(t('选中的文字已变化，请重新选择'));
    const highlights=selectedHighlights(source,latest.annotations,range);
    if(highlights.length)await annotationWrite('annotations/clear-highlights',{etag,selection:range,highlights});
   })().catch(error=>notify(error.message));return;
  }
  void (async()=>{
   const expected=await stableNote(),anchor=makeAnchor(session.text,range,expected);
   if(!anchor)throw new Error(t('请重新选择有效文字'));
   await annotationWrite('annotations',{type:'highlight',anchor,etag:expected,color:color||'yellow'});
  })().catch(error=>notify(error.message));
 };
 const createComment=async(content:string,range:AnnotationSelection|null)=>{
  if(range&&annotationDraft?.exact!==session.text.slice(range.from,range.to))throw new Error(t('选中的文字已变化，请重新选择'));
  const etag=range?await stableNote():session.note?.etag;
  const anchor=range?makeAnchor(session.text,range,etag||''):null;
  if(range&&!anchor)throw new Error(t('请重新选择有效文字'));
  await annotationWrite('annotations',{type:'comment',anchor,etag,content});
 };
 const reanchorAnnotation=async(item:Annotation)=>{
  const sel=editor.current?.state.selection.main as {from:number,to:number}|undefined;
  if(!sel||sel.from===sel.to)throw new Error(t('请先在正文中选择新的关联文字'));
  const etag=await stableNote(),anchor=makeAnchor(session.text,sel,etag);
  if(!anchor)throw new Error(t('选区无效'));
  await annotationWrite('annotations/'+item.id,{revision:item.revision,anchor,etag},'PATCH');
 };
 const largeOutline=ext==='md'&&text.length>128*1024;
 const [workerOutline,setWorkerOutline]=useState<{text:string,headings:DocumentHeading[]}>();
 const outline=useMemo(()=>ext!=='md'?[]:largeOutline?(workerOutline?.text===text?workerOutline.headings:[]):documentHeadings(text),[text,ext,largeOutline,workerOutline]);
 useEffect(()=>{
  if(!active||!largeOutline)return;
  // Do not parse a large note a second time on the UI thread just for its index.
  let worker:Worker|undefined;
  const timer=setTimeout(()=>{
   worker=new Worker(new URL('./rich-markdown.worker.ts',import.meta.url),{type:'module'});
   const stop=()=>{worker?.terminate();worker=undefined;};
   worker.onmessage=({data})=>{stop();if(data.headings)setWorkerOutline({text,headings:data.headings});};
   worker.onerror=()=>stop();
   worker.postMessage({text,headingsOnly:true});
  },120);
  return()=>{clearTimeout(timer);worker?.terminate();};
 },[active,largeOutline,text]);
 useEffect(()=>{
  const element=area.current;if(!element||!active||ext!=='md')return;
  let frame=0;
  const update=()=>{frame=0;if(!visible.current||!outline.length)return;
   const position=element.scrollTop>0&&element.scrollTop+element.clientHeight>=element.scrollHeight-2?session.text.length:editor.current?.sourceAtHeight?.(element.getBoundingClientRect().top+32);
   if(position==null)return;
   let from=0,to=outline.length;
   while(from<to){const middle=(from+to)>>>1;if(outline[middle].pos<=position)from=middle+1;else to=middle;}
   setCurrentHeading(outline[Math.max(0,from-1)].pos);
  };
  const schedule=()=>{if(!frame)frame=requestAnimationFrame(update);};
  element.addEventListener('scroll',schedule,{passive:true});element.addEventListener('vault-document-rendered',schedule);element.addEventListener('load',schedule,true);
  const mutation=new MutationObserver(schedule);mutation.observe(element,{subtree:true,childList:true});
  const resize=new ResizeObserver(schedule);resize.observe(element);schedule();
  return()=>{cancelAnimationFrame(frame);mutation.disconnect();resize.disconnect();element.removeEventListener('scroll',schedule);element.removeEventListener('vault-document-rendered',schedule);element.removeEventListener('load',schedule,true);};
 },[active,ext,mode,outline,session,!!note]);
 const matches=useMemo(()=>{if(!search)return [];const lower=text.toLocaleLowerCase(),needle=search.toLocaleLowerCase(),out:number[]=[];let at=0;while((at=lower.indexOf(needle,at))>=0&&out.length<10000){out.push(at);at+=Math.max(1,needle.length);}return out;},[text,search]);
 useEffect(()=>{if(textFile||!active)return;const changed=(event:Event)=>{if(affected('file?path='+encodeURIComponent(path),(event as CustomEvent<Change>).detail))setResourceVersion(value=>value+1);};window.addEventListener('vault-data-changed',changed);return()=>window.removeEventListener('vault-data-changed',changed);},[path,textFile,active]);
 useEffect(()=>{
  if(!textFile||ext==='base')return;const controller=new AbortController();if(active)void loadDocument(session,controller.signal,!!session.stale);
  const changed=(event:Event)=>{const change=(event as CustomEvent<Change>).detail;if(!affected('file?path='+encodeURIComponent(path),change))return;session.stale=true;if(active)void loadDocument(session,controller.signal,true);};
  const restored=(event:Event)=>{if((event as CustomEvent).detail!==path)return;session.stale=true;if(active)void loadDocument(session,controller.signal,true);};
  window.addEventListener('vault-data-changed',changed);window.addEventListener('vault-restored',restored);
  return()=>{controller.abort();window.removeEventListener('vault-data-changed',changed);window.removeEventListener('vault-restored',restored);};
 },[session,active,textFile,ext,path]);
 useEffect(()=>{sessionStorage.setItem(viewKey+':mode',mode);},[mode,viewKey]);
 useEffect(()=>{sessionStorage.setItem(viewKey+':side',String(side));},[side,viewKey]);
 useEffect(()=>{if(outlinePreference!==null)sessionStorage.setItem(viewKey+':outline',String(outlinePreference));},[outlinePreference,viewKey]);
 useEffect(()=>{
  const element=body.current;if(!element||!active||ext!=='md')return;
  const resize=()=>setCompactOutline(element.clientWidth<900);
  const observer=new ResizeObserver(resize);observer.observe(element);resize();
  return()=>observer.disconnect();
 },[active,ext,!!note]);
 useEffect(()=>{
  if(!active||!compactOutline||!outlineVisible)return;
  const key=(event:KeyboardEvent)=>{if(event.key==='Escape'&&!event.defaultPrevented&&!event.isComposing&&!document.querySelector('dialog[open]')){setOutlinePreference(false);outlineToggle.current?.focus();}};
  window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);
 },[active,compactOutline,outlineVisible]);
 useEffect(()=>{if(!active)setMore(false);},[active]);
 useEffect(()=>{
  if(!active)return;
  const key=(event:KeyboardEvent)=>{if(event.defaultPrevented||event.isComposing||document.querySelector('dialog[open]'))return;if(event.key==='Escape')setSide(false);if((event.metaKey||event.ctrlKey)&&event.key==='s'){event.preventDefault();void saveDocument(session);}if((event.metaKey||event.ctrlKey)&&event.key==='f'&&(mode==='read'||ext==='md'&&mode==='live')){event.preventDefault();setFind(true);}};
  window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);
 },[active,mode,session,ext]);
 useEffect(()=>{
  const element=area.current;if(!element)return;
  let settle:ReturnType<typeof setTimeout>|undefined;
  const scroll=()=>{if(visible.current&&element.getClientRects().length&&restored.current)sessionStorage.setItem(viewKey+':scroll',String(element.scrollTop));};
  const render=()=>{if(!visible.current||!element.getClientRects().length)return;const saved=Number(sessionStorage.getItem(viewKey+':scroll')||0);if(!restored.current&&session.note&&element.querySelector('.markdown-section,.rich-prose,.plain-reading,.cm-content,iframe')){clearTimeout(settle);if(element.scrollHeight-element.clientHeight>=saved){element.scrollTop=saved;restored.current=true;}else settle=setTimeout(()=>{if(visible.current&&!element.querySelector('.markdown .subtle')){element.scrollTop=saved;restored.current=true;}},160);}const anchor=sessionStorage.getItem('jump:'+path);if(anchor){const heading=anchor.startsWith('^')?Array.from(element.querySelectorAll('p,li')).find(node=>node.textContent?.trim().endsWith(anchor)):Array.from(element.querySelectorAll('h1,h2,h3,h4,h5,h6')).find(node=>node.textContent===anchor);if(heading){sessionStorage.removeItem('jump:'+path);pendingAnchor.current='';editor.current?.revealTarget?.(heading);heading.scrollIntoView({block:'start'});}else if(pendingAnchor.current!==anchor&&element.querySelector('.markdown-section,.rich-prose')){const heading=outline.find(item=>item.label===anchor||item.label.replace(/[*_`]/g,'')===anchor),pos=heading?.pos??(anchor.startsWith('^')?text.indexOf(anchor):-1);if(pos>=0){pendingAnchor.current=anchor;if(editor.current){editor.current.dispatch({selection:{anchor:pos},scrollIntoView:true});sessionStorage.removeItem('jump:'+path);}else element.dispatchEvent(new CustomEvent('vault-reading-jump',{detail:{pos,label:anchor}}));}}}};
  const navigate=(event:Event)=>{if((event as CustomEvent).detail===path){pendingAnchor.current='';render();}};window.addEventListener('vault-navigation-anchor',navigate);element.addEventListener('scroll',scroll,{passive:true});element.addEventListener('vault-document-rendered',render);const observer=new MutationObserver(()=>{if(!restored.current||pendingAnchor.current)render();});observer.observe(element,{childList:true,subtree:true});window.addEventListener('pagehide',scroll);render();
  return()=>{scroll();clearTimeout(settle);observer.disconnect();window.removeEventListener('pagehide',scroll);window.removeEventListener('vault-navigation-anchor',navigate);element.removeEventListener('scroll',scroll);element.removeEventListener('vault-document-rendered',render);};
 },[viewKey,path,note,mode,active,outline]);
 useEffect(()=>{if(!active)area.current?.querySelectorAll<HTMLMediaElement>('video,audio').forEach(media=>media.pause());},[active]);
 const toggleTask=useCallback((index:number)=>{const tasks=[...session.text.matchAll(/^[ \t]*[-*+] \[([ xX])\]/gm)];if(tasks[index]){const pos=tasks[index].index!+tasks[index][0].indexOf('[')+1;changeDocument(session,session.text.slice(0,pos)+(session.text[pos]===' '?'x':' ')+session.text.slice(pos+1));}},[session]);
 const jump=(pos:number,label?:string)=>{
  if(mode!=='read'&&editor.current){editor.current.dispatch({selection:{anchor:pos},scrollIntoView:true});editor.current.focus();return;}
  const element=area.current;if(!element)return;element.dispatchEvent(new CustomEvent('vault-reading-jump',{detail:{pos,label,needle:search}}));
  if(label){sessionStorage.setItem('jump:'+path,label);const heading=Array.from(element.querySelectorAll('h1,h2,h3,h4,h5,h6')).find(node=>node.textContent===label);if(heading){sessionStorage.removeItem('jump:'+path);heading.scrollIntoView({block:'start'});}return;}
  const walker=document.createTreeWalker(element.querySelector('.markdown')||element,NodeFilter.SHOW_TEXT);const needle=search.toLocaleLowerCase();let node:Node|null,count=0;const wanted=Math.max(0,matches.indexOf(pos));
  while((node=walker.nextNode())){const content=node.textContent?.toLocaleLowerCase()||'';let at=0;while(needle&&(at=content.indexOf(needle,at))>=0){if(count++===wanted){const range=document.createRange();range.setStart(node,at);range.setEnd(node,at+search.length);window.getSelection()?.removeAllRanges();window.getSelection()?.addRange(range);node.parentElement?.scrollIntoView({block:'center'});return;}at+=needle.length;}}

 };
 const jumpToOutline=(heading:DocumentHeading)=>{
  setCurrentHeading(heading.pos);
  if(!editor.current){pendingOutlineJump.current=heading;return;}
  const view=editor.current;pendingOutlineJump.current=undefined;
  jump(heading.pos,heading.label);
  requestAnimationFrame(()=>{
   if(editor.current!==view||!visible.current||!area.current)return;
   const top=view.sourceTop?.(heading.pos);
   if(top!=null)area.current.scrollTop+=top-area.current.getBoundingClientRect().top-32;
  });
 };
 const releaseEditor=(view:any)=>{sessionStorage.setItem(viewKey+':cursor',String(view.state.selection.main.head));editor.current=null;};
 const readyEditor=(view:any)=>{editor.current=view;area.current?.dispatchEvent(new CustomEvent('vault-document-rendered'));const requested=sessionStorage.getItem('cursor:'+path),stored=requested??sessionStorage.getItem(viewKey+':cursor');if(stored!==null){sessionStorage.removeItem('cursor:'+path);view.dispatch({selection:{anchor:Math.min(Number(stored)||0,view.state.doc.length)},scrollIntoView:true,...(requested===null&&view.revealTarget?{restoreCursor:true}:{})});}view.dom.addEventListener('keyup',()=>sessionStorage.setItem(viewKey+':cursor',String(view.state.selection.main.head)));if(pendingOutlineJump.current)jumpToOutline(pendingOutlineJump.current);};
 if(ext==='base')return <LazyBoundary><Suspense fallback={<p>{t("正在打开视图…")}</p>}><BaseViewer path={path} onOpen={onOpen} notify={notify}/></Suspense></LazyBoundary>;
 if(!textFile)return <MediaFileView path={path} ext={ext} vaultRoot={vaultRoot} active={active} viewKey={viewKey} notify={notify}/>;
 if(!note&&!(isHtml&&mode==='read'))return <div className={'empty-state '+(session.error?'error':'')}>{session.error||t("正在打开文档…")}{session.error&&<button onClick={()=>void loadDocument(session,undefined,true)}>{t("重试")}</button>}</div>;
 return <div className={'document'+(wide||isHtml?' wide-content':'')} onKeyDown={event=>{
  if(!active||ext!=='md'||event.defaultPrevented||event.nativeEvent.isComposing||!(event.metaKey||event.ctrlKey)||event.altKey)return;
  if(event.target instanceof Element&&event.target.closest('input,textarea,[contenteditable=true]'))return;
  const key=event.key.toLowerCase();if(key!=='z'&&key!=='y')return;
  event.preventDefault();travelDocument(session,key==='y'||event.shiftKey?'redo':'undo');
 }}><div className="document-toolbar"><div className="toolbar-actions"><span role="status" className={'save-state '+(session.state.includes(t("冲突"))||session.error?'error':'')}>{t(session.state)}</span>{ext==='md'?<button className={'source-toggle'+(mode==='source'?' active':'')} title={t(mode==='source'?'返回正文':'查看源码')} aria-pressed={mode==='source'} onClick={()=>setMode(mode==='source'?'live':'source')}><Code size={14}/><span>{t(mode==='source'?'返回正文':'查看源码')}</span></button>:<div className="segmented" aria-label={t("文档模式")}><button className={mode==='read'?'active':''} title={isHtml?t("网页"):t("阅读")} aria-pressed={mode==='read'} onClick={()=>setMode('read')}><Eye size={14}/><span>{isHtml?t("网页"):t("阅读")}</span></button>{!isHtml&&<button className={mode==='live'?'active':''} title={t("实时编辑")} aria-pressed={mode==='live'} onClick={()=>setMode('live')}><FileText size={14}/><span>{t("编辑")}</span></button>}<button className={mode==='source'?'active':''} title={t("源码")} aria-pressed={mode==='source'} onClick={()=>setMode('source')}><Code size={14}/><span>{t("源码")}</span></button></div>}{!isHtml&&onWidthChange&&<Action title={wide?t("标准宽度"):t("宽版阅读")} onClick={onWidthChange}>{wide?<Minimize2 size={15}/>:<Maximize2 size={15}/>}</Action>}{ext==='md'&&<>{(['undo','redo'] as const).map(direction=><button key={direction} className="icon-button" title={t(direction==='undo'?'撤销':'重做')} aria-label={t(direction==='undo'?'撤销':'重做')} disabled={documentHistory(session).busy||!documentHistory(session)[direction].length} onClick={()=>travelDocument(session,direction)}>{direction==='undo'?<Undo2 size={16}/>:<Redo2 size={16}/>}</button>)}</>}{ext==='md'&&<Action title={t('评论')} onClick={()=>{setSide(false);setCommentsOpen(value=>!value);}}><MessageCircle size={16}/></Action>}<Action title={t("文档信息")} onClick={()=>{setCommentsOpen(false);setSide(value=>!value);}}><PanelRight size={16}/></Action><Action title={t("更多操作")} onClick={event=>{moreAnchor.current=event.currentTarget;setMore(true);}}><MoreHorizontal size={18}/></Action></div></div>
  {more&&moreAnchor.current&&<ActionMenu title={t("文档操作")} anchor={moreAnchor.current} onClose={()=>setMore(false)}><button onClick={()=>{void saveDocument(session);setMore(false);}}>{t("保存文档")}{" "}<kbd>⌘ / Ctrl S</kbd></button><button onClick={()=>{setMore(false);if(mode==='read'||ext==='md'&&mode==='live')setFind(value=>!value);else void import('./editor').then(module=>{if(editor.current)module.openSearchPanel(editor.current);});}}>{t("文内查找")}{" "}<kbd>⌘ / Ctrl F</kbd></button><button onClick={()=>{setMore(false);onRecord('history',path);}}>{t("版本历史")}</button><a href={media(path,true)}>{t("下载原文件")}</a></ActionMenu>}

  {session.annotationError&&<div className="conflict-banner" role="alert"><Diagnostic message={session.annotationError}/></div>}
  {session.error&&<div className="conflict-banner">{<Diagnostic message={session.error}/>}{session.dirty&&<button onClick={()=>{const url=URL.createObjectURL(new Blob([session.text],{type:'text/plain;charset=utf-8'})),link=document.createElement('a');link.href=url;link.download=name(path)+'.draft.txt';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}}>{t("下载当前草稿")}</button>}{session.state.includes(t("冲突"))&&<button onClick={async()=>{const latest=await api<Note>('file?path='+encodeURIComponent(path),undefined,undefined,{force:true});const original=window.open('','_blank');if(original){original.document.body.textContent=latest.text;original.document.title=t("磁盘版本 · ")+name(path);}if(confirm(t("核对磁盘版本后，使用当前编辑内容保存？"))){acceptDiskVersion(session,latest.etag);void saveDocument(session);}}}>{t("查看磁盘版本并合并")}</button>}</div>}
  {find&&(mode==='read'||ext==='md'&&mode==='live')&&<div className="reading-search"><input autoFocus aria-label={t("文内查找")} placeholder={t("查找正文…")} value={search} onChange={event=>{setSearch(event.target.value);setMatch(0);}} onKeyDown={event=>{if(event.key==='Enter'&&matches.length)jump(matches[match%matches.length]);if(event.key==='Escape')setFind(false);}}/><span>{matches.length?`${match%matches.length+1} / ${matches.length}`:t("0 个匹配")}</span><button onClick={()=>{if(matches.length){const next=(match+1)%matches.length;setMatch(next);jump(matches[next]);}}}>{t("下一个")}</button></div>}
  {session.manualSave&&<div className="ai-draft-banner" role="status"><span>{t("AI 草稿尚未写入文件")}</span><button onClick={()=>void saveDocument(session)}>{t("保存草稿")}</button><button onClick={()=>{if(confirm(t("丢弃当前 AI 草稿并恢复磁盘正文？")))void discardAiDraft(session).catch(error=>notify(error.message));}}>{t("丢弃草稿")}</button></div>}
  {selectionMenu&&<div className="ai-selection-menu" role="menu" style={{left:selectionMenu.x,top:selectionMenu.y}} onPointerDown={event=>event.stopPropagation()}>
   {selectionMenu.image&&<button autoFocus role="menuitem" onClick={()=>{const image=selectionMenu.image!;setSelectionMenu(undefined);notify(t('design.imageCopying'));void imageCopy.current.run(signal=>copyNoteImage({target:image.target,url:image.url,notePath:path,root:vaultRoot},signal)).then(done=>{if(done)notify(t('design.imageCopied'));}).catch(error=>notify((error as Error).message));}}><ClipboardCopy size={14}/>{t('design.copySourceImage')}</button>}
   {!!selectionMenu.text.trim()&&<button autoFocus={!selectionMenu.image} role="menuitem" onClick={()=>{addAiReference({root:vaultRoot,path,text:selectionMenu.text});setSelectionMenu(undefined);}}>{t("添加到 AI 对话")}</button>}
   {ext==='md'&&selectionMenu.range&&<><button role="menuitem" onClick={()=>{requestAnnotation('highlight','yellow',selectionMenu.range!);setSelectionMenu(undefined);}}>{t('添加高亮')}</button><button role="menuitem" disabled={!selectedHighlights(session.text,annotations,selectionMenu.range).length} onClick={()=>{requestAnnotation('clear-highlight',undefined,selectionMenu.range!);setSelectionMenu(undefined);}}>{t('清除高亮')}</button><button role="menuitem" onClick={()=>{requestAnnotation('comment',undefined,selectionMenu.range!);setSelectionMenu(undefined);}}>{t('添加评论')}</button></>}
  </div>}
  <div ref={body} className="document-body">{ext==='md'&&<DocumentOutline id={outlineId} headings={outline} compact={compactOutline} expanded={outlineVisible} current={outline.some(heading=>heading.pos===currentHeading)?currentHeading:outline[0]?.pos} toggleRef={outlineToggle} onToggle={()=>setOutlinePreference(!outlineVisible)} onJump={(heading,keepOutline)=>{jumpToOutline(heading);if(compactOutline&&!keepOutline)setOutlinePreference(false);}}/>}<div ref={area} className={'writing-area'+(isHtml?' html-writing-area':'')} onContextMenu={event=>{
   if(!active||!['md','txt'].includes(ext))return;
   const marked=(event.nativeEvent as MouseEvent & {leafloomImage?:{target:string,url:string}}).leafloomImage;
   const image=(event.target as HTMLElement).closest('img');
   const noteImage=marked||(image&&area.current?.contains(image)?{target:image.dataset.vaultSrc||'',url:image.currentSrc||image.src}:undefined);
   const selection=window.getSelection();let selected='';
   const range=editor.current?.state.selection.main as {from:number,to:number}|undefined;
   if(range&&range.from!==range.to)selected=session.text.slice(range.from,range.to);
   if(!selected&&!noteImage&&selection?.rangeCount&&area.current?.contains(selection.anchorNode)&&area.current?.contains(selection.focusNode))selected=selection.toString();
   if(!selected.trim()&&!(noteImage&&(noteImage.target||noteImage.url)))return;
   event.preventDefault();
   const items=1+(selected.trim()?1:0)+(ext==='md'&&range&&range.from!==range.to?3:0);
   setSelectionMenu({x:Math.max(8,Math.min(event.clientX,window.innerWidth-190)),y:Math.max(8,Math.min(event.clientY,window.innerHeight-8-items*36)),text:selected,...(noteImage&&(noteImage.target||noteImage.url)?{image:noteImage}:{}),...(range&&range.from!==range.to?{range:{from:range.from,to:range.to}}:{})});
  }}>
   <LazyBoundary><Suspense fallback={<p className="pad subtle">{t("正在打开内容…")}</p>}>{ext==='md'&&mode!=='source'?<RichEditor key={path+'rich'} initial={text} path={path} root={vaultRoot} session={session} active={active} annotations={annotations} onAnnotation={requestAnnotation} onOpenAnnotation={openAnnotation} onChange={(value,meta)=>changeDocument(session,value,meta)} onOpen={onOpen} onRelease={releaseEditor} onReady={readyEditor} onSource={position=>{sessionStorage.setItem('cursor:'+path,String(position));setMode('source');}}/>:mode==='read'?(isHtml?active&&<HtmlPreview path={path} root={vaultRoot} draft={session.dirty?text:undefined} active/>:<pre className="plain-reading">{text}</pre>):<LiveEditor key={path+mode+(ext==='md'?'':session.externalEpoch)} initial={text} path={path} root={vaultRoot} active={active} annotations={annotations} onOpenAnnotation={openAnnotation} source={mode==='source'||ext!=='md'} session={ext==='md'?session:undefined} onChange={(value,meta)=>changeDocument(session,value,meta)} onOpen={onOpen} onRelease={releaseEditor} onReady={readyEditor}/>}</Suspense></LazyBoundary>
  </div>{commentsOpen&&ext==='md'&&note&&<CommentsPanel annotations={annotations} source={session.text} selectedId={selectedAnnotation}
   draft={annotationDraft} onDraft={value=>setAnnotationDraft(value&&{...value,exact:value.range?session.text.slice(value.range.from,value.range.to):undefined})}
   onCreate={createComment} onReply={async(item,content)=>{await annotationWrite('annotations/'+item.id+'/messages',{content});}}
   onEditMessage={async(item,message,content)=>{await annotationWrite('annotations/'+item.id+'/messages/'+message.id,{revision:message.revision,content},'PATCH');}}
   onStatus={async(item,status)=>{await annotationWrite('annotations/'+item.id,{revision:item.revision,status},'PATCH');}}
   onDelete={async(item)=>{await annotationWrite('annotations/'+item.id,{revision:item.revision},'DELETE');}}
   onJump={item=>{const range=resolveAnchor(session.text,item.anchor);if(!range){notify(t('定位已失效，请重新关联'));return;}if(editor.current){editor.current.dispatch({selection:{anchor:range.from,head:range.to},scrollIntoView:true});}else jump(range.from);}}
   onReanchor={reanchorAnnotation} onClose={()=>setCommentsOpen(false)}/>
   }{side&&note&&<aside className="related-panel"  aria-label={t("文档信息")}><div className="info-heading"><strong>{t("文档信息")}</strong><button className="icon-button" aria-label={t("关闭文档信息")} onClick={()=>setSide(false)}>×</button></div><details open><summary>{t("属性")}</summary><Properties note={note} onUpdate={value=>{if(!applyProperties(session,value))notify(t("正文有未保存修改；属性已保存，请合并后再保存正文"));}} notify={notify}/></details><details open><summary>{t("文档目录")}{" "}<span>{outline.length}</span></summary><div className="outline"><VirtualList items={outline} itemKey={item=>String(item.pos)} estimate={30} height={360} render={item=><button style={{paddingLeft:8+(item.depth-1)*10}} onClick={()=>jump(item.pos,item.label)}>{item.label}</button>}/>{!outline.length&&<p className="hint">{t("暂无标题")}</p>}</div></details><details open><summary>{t("反向链接")}{" "}<span>{related?.incoming.length||0}</span></summary>{related?.incoming.map((target:string)=><button className="relation-link" key={target} onClick={()=>onOpen(target)}><Link2 size={12}/>{name(target)}</button>)}</details><details><summary>{t("关联文档")}{" "}<span>{related?.outgoing.length||0}</span></summary>{related?.outgoing.map((target:string)=><button className="relation-link" key={target} onClick={()=>onOpen(target)}>{name(target)}</button>)}</details></aside>}</div></div>;
});
