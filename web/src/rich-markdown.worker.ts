import {documentHeadings,parseRichMarkdown} from './rich-markdown';
self.onmessage=(event:MessageEvent<{text:string,headingsOnly?:boolean}>)=>{
 const {text,headingsOnly}=event.data;
 try{self.postMessage(headingsOnly?{headings:documentHeadings(text)}:{parsed:parseRichMarkdown(text)});}catch(error){self.postMessage({error:String(error)});}
};
