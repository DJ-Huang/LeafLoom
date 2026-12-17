import {Extension} from '@tiptap/core';
import type {Node as PMNode} from '@tiptap/pm/model';
import {Plugin,PluginKey,TextSelection} from '@tiptap/pm/state';
import type {EditorState,Selection,Transaction} from '@tiptap/pm/state';
import {Decoration,DecorationSet} from '@tiptap/pm/view';
import type {EditorView} from '@tiptap/pm/view';
import {t} from './i18n';
import type {MarkdownBridge} from './rich-markdown';

type Block={node:PMNode,pos:number};
type Section=Block&{level:number,body:number,end:number};
type Outline={blocks:Block[],sections:Map<number,Section>};
type FoldDisplay={outline:Outline,folded:ReadonlySet<number>,decorations:DecorationSet};
type FoldAction={kind:'toggle',pos:number}|{kind:'reveal',from:number,to:number}|{kind:'reset'};

export const richSectionFoldKey=new PluginKey<FoldDisplay>('leafloomBodySections');

// Only document-level headings divide the note. A heading quoted inside a
// blockquote or list stays part of that block, as do fenced code and embeds.
function indexSections(doc:PMNode):Outline{
 const blocks:Block[]=[],sections=new Map<number,Section>(),parents:Section[]=[];
 doc.forEach((node,pos)=>{
  const block={node,pos};blocks.push(block);
  if(node.type.name!=='heading')return;
  const level=Number(node.attrs.level);
  while(parents.length&&parents.at(-1)!.level>=level)parents.pop()!.end=pos;
  const section={...block,level,body:pos+node.nodeSize,end:doc.content.size};
  sections.set(pos,section);parents.push(section);
 });
 return {blocks,sections};
}
const covers=(section:Section,from:number,to:number)=>from===to?
 from>=section.body&&from<section.end:from<section.end&&to>section.body;

function reveal(folded:ReadonlySet<number>,outline:Outline,from:number,to:number):ReadonlySet<number>{
 let visible:Set<number>|undefined;
 for(const pos of folded){
  const section=outline.sections.get(pos);
  if(section&&covers(section,from,to)){visible??=new Set(folded);visible.delete(pos);}
 }
 return visible??folded;
}

// A normal edit elsewhere can move a fold. Never guess after its own heading
// or body changes: text, structure, and images become visible immediately.
function remap(previous:FoldDisplay,outline:Outline,tr:Transaction):ReadonlySet<number>{
 if(!previous.folded.size)return previous.folded;
 const folded=new Set<number>();
 for(const pos of previous.folded){
  const before=previous.outline.sections.get(pos)!;
  const mapped=tr.mapping.mapResult(pos,1);
  const after=outline.sections.get(mapped.pos);
  if(!mapped.deleted&&after&&before.node===after.node&&
   tr.before.content.cut(before.body,before.end).eq(tr.doc.content.cut(after.body,after.end)))folded.add(after.pos);
 }
 return folded;
}
function action(state:EditorState,value:FoldAction){
 return state.tr.setMeta(richSectionFoldKey,value).setMeta('addToHistory',false);
}
export function revealRichSectionTarget(view:EditorView,target:Element){
 const display=richSectionFoldKey.getState(view.state);
 if(!display?.folded.size||!target.closest('.rich-section-hidden'))return;
 try{
  const pos=view.posAtDOM(target,0);
  view.dispatch(action(view.state,{kind:'reveal',from:pos,to:pos}));
 }catch{/* The original navigation remains safe if the DOM is being replaced. */}
}

/** Reopening a note should not unfold a section just to restore an old caret. */
export function visibleRichSectionSelection(state:EditorState,selection:Selection){
 const display=richSectionFoldKey.getState(state);
 if(!display?.folded.size)return selection;
 for(const section of display.outline.sections.values()){
  if(display.folded.has(section.pos)&&covers(section,selection.from,selection.to))
   return TextSelection.create(state.doc,section.pos+1);
 }
 return selection;
}

function toggle(view:EditorView,button:HTMLButtonElement,at:()=>number|undefined){
 const widgetPos=at();if(widgetPos==null||view.composing||!view.editable)return;
 const pos=widgetPos-1,display=richSectionFoldKey.getState(view.state),section=display?.outline.sections.get(pos);
 if(!display||!section)return;
 const focus=button===button.ownerDocument.activeElement;
 const tr=action(view.state,{kind:'toggle',pos}),{from,to}=tr.selection;
 if(!display.folded.has(pos)&&covers(section,from,to))tr.setSelection(TextSelection.create(tr.doc,pos+1));
 view.dispatch(tr);
 // The decoration's key changes with its accessible text. Keep keyboard focus
 // on the replacement, without returning it to a now-hidden caret.
 if(focus)(view.nodeDOM(pos) as HTMLElement|null)?.querySelector<HTMLButtonElement>('button.rich-section-toggle')?.focus({preventScroll:true});
}

function decorations(doc:PMNode,outline:Outline,folded:ReadonlySet<number>):DecorationSet{
 const result:Decoration[]=[];let hiddenUntil=-1;
 for(const {node,pos} of outline.blocks){
  const end=pos+node.nodeSize;
  if(pos<hiddenUntil){result.push(Decoration.node(pos,end,{class:'rich-section-hidden','aria-hidden':'true'}));continue;}
  const section=outline.sections.get(pos);
  if(!section||section.body>=section.end)continue;
  const closed=folded.has(pos),name=node.textContent.trim()||t('document.untitledSection');
  const label=t(closed?'document.expandBodySection':'document.collapseBodySection',{heading:name});
  result.push(Decoration.node(pos,end,{class:'rich-section-heading'}));
  result.push(Decoration.widget(pos+1,(view,getPos)=>{
   const button=view.dom.ownerDocument.createElement('button');
   button.type='button';button.className='rich-section-toggle';button.contentEditable='false';
   button.setAttribute('aria-label',label);button.setAttribute('aria-expanded',String(!closed));button.title=label;
   button.addEventListener('click',()=>toggle(view,button,getPos));return button;
  },{side:-1,ignoreSelection:true,stopEvent:()=>true,key:JSON.stringify(['body-fold',node.attrs.sourceId||pos,label,closed])}));
  if(closed)hiddenUntil=section.end;
 }
 return DecorationSet.create(doc,result);
}

type StoredFolds={etag:string,offsets:number[]};
const MAX_PERSISTED_FOLDS=512;
const preferenceKey=(root:string,path:string)=>'leafloom-body-sections:'+JSON.stringify([root,path]);
function readFolds(root:string,path:string,etag:string):ReadonlySet<number>{
 if(!etag)return new Set();
 try{
  const item:StoredFolds|null=JSON.parse(localStorage.getItem(preferenceKey(root,path))||'null');
  if(item?.etag===etag&&Array.isArray(item.offsets)&&item.offsets.length<=MAX_PERSISTED_FOLDS)
   return new Set(item.offsets.filter(value=>Number.isSafeInteger(value)&&value>=0));
 }catch{/* No view storage is needed to use the editor. */}
 return new Set();
}
function positions(bridge:MarkdownBridge){
 return new Map(bridge.blocks.filter(block=>block.node.type==='heading').map(block=>[block.id,block.from]));
}
export function saveRichSectionFolds(state:EditorState,root:string,path:string,bridge:MarkdownBridge,etag:string){
 const choice=richSectionFoldKey.getState(state);
 if(!choice||!etag)return;
 try{
  const key=preferenceKey(root,path);
  if(!choice.folded.size){localStorage.removeItem(key);return;}
  const source=positions(bridge),offsets:number[]=[];
  for(const {node,pos} of choice.outline.sections.values()){
   if(!choice.folded.has(pos))continue;
   const at=source.get(node.attrs.sourceId);
   if(at!==undefined)offsets.push(at);
   if(offsets.length===MAX_PERSISTED_FOLDS)break;
  }
  localStorage.setItem(key,JSON.stringify({etag,offsets} satisfies StoredFolds));
 }catch{/* The control still works when storage is unavailable. */}
}

export function richSectionFoldExtension(root:string,path:string,bridge:MarkdownBridge,openingEtag:string){
 const saved=readFolds(root,path,openingEtag);
 return Extension.create({name:'leafloomBodySectionDisplay',addProseMirrorPlugins(){
  return [new Plugin<FoldDisplay>({
   key:richSectionFoldKey,
   state:{
    init:(_,state)=>{
     const outline=indexSections(state.doc),folded=new Set<number>();
     if(saved.size){
      const source=positions(bridge);
      for(const section of outline.sections.values()){
       const at=source.get(section.node.attrs.sourceId);
       if(section.body<section.end&&at!==undefined&&saved.has(at))folded.add(section.pos);
      }
     }
     const visible=reveal(folded,outline,state.selection.from,state.selection.to);
     return {outline,folded:visible,decorations:decorations(state.doc,outline,visible)};
    },
    apply:(tr,previous)=>{
     const change=tr.getMeta(richSectionFoldKey) as FoldAction|undefined;
     const outline=tr.docChanged?indexSections(tr.doc):previous.outline;
     let folded=change?.kind==='reset'?new Set<number>():tr.docChanged?remap(previous,outline,tr):previous.folded;
     if(change?.kind==='toggle'){
      const section=outline.sections.get(change.pos);
      if(section&&section.body<section.end){
       const next=new Set(folded);
       if(next.has(change.pos))next.delete(change.pos);else next.add(change.pos);
       folded=next;
      }
     }
     if(change?.kind==='reveal')folded=reveal(folded,outline,change.from,change.to);
     if(tr.selectionSet||tr.docChanged)folded=reveal(folded,outline,tr.selection.from,tr.selection.to);
     return outline===previous.outline&&folded===previous.folded&&!tr.getMeta('leafloomLocale')?
      previous:{outline,folded,decorations:decorations(tr.doc,outline,folded)};
    },
   },
   props:{
    decorations:state=>richSectionFoldKey.getState(state)?.decorations??DecorationSet.empty,
    handleKeyDown(view,event){
     const selection=view.state.selection;
     if(view.composing||event.isComposing||!selection.empty||!['Delete','Backspace'].includes(event.key))return false;
     const display=richSectionFoldKey.getState(view.state);
     if(!display?.folded.size)return false;
     for(const pos of display.folded){
      const section=display.outline.sections.get(pos)!;
      if(event.key==='Delete'?selection.from===section.body-1:selection.from===section.end+1){
       // One press exposes the adjacent hidden text before it can be merged
       // or removed by a normal boundary edit.
       event.preventDefault();
       view.dispatch(action(view.state,{kind:'reveal',from:section.body,to:section.end}));
       return true;
      }
     }
     return false;
    },
   },
   view(){return {update(view,previous){
    const current=richSectionFoldKey.getState(view.state),before=richSectionFoldKey.getState(previous);
    if(current?.folded.size&&current.folded!==before?.folded)
     view.dom.querySelectorAll<HTMLMediaElement>('.rich-section-hidden :is(video,audio)').forEach(media=>{if(!media.paused)media.pause();});
   }};},
  })];
 }});
}
