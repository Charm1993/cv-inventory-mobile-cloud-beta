/* Same-origin PDF.js, no remote OCR or document uploads. */
(function(root){
  let loader;
  async function module(){
    if(!loader)loader=import('./pdf/pdf.min.mjs').then(m=>{m.GlobalWorkerOptions.workerSrc=new URL('pdf/pdf.worker.min.mjs',location.href).href;return m;}).catch(e=>{loader=null;throw e;});
    return loader;
  }
  async function open(b64){
    const m=await module(),bytes=Uint8Array.from(atob(b64),c=>c.charCodeAt(0));
    if(bytes.length>1048576||String.fromCharCode(...bytes.slice(0,5))!=='%PDF-')throw new Error('Invalid PDF or over 1 MiB.');
    const base=new URL('pdf/',location.href).href;
    const task=m.getDocument({data:bytes,isEvalSupported:false,enableXfa:false,disableFontFace:true,cMapUrl:base+'cmaps/',cMapPacked:true,standardFontDataUrl:base+'standard_fonts/',useSystemFonts:true});
    task.onPassword=()=>task.destroy();
    let doc;
    try{doc=await task.promise;if(doc.numPages<1||doc.numPages>10)throw new Error('PDF must contain 1–10 pages. Split larger files first.');return doc;}
    catch(e){try{await task.destroy();}catch{}throw new Error(e?.message||'Cannot open PDF. Check password protection.');}
  }
  async function text(doc,n){
    const p=await doc.getPage(n),content=await p.getTextContent();
    // Group positioned text in visual rows (helps two-column payment summaries).
    const rows=[];
    for(const it of content.items){
      if(typeof it.str!=='string'||!it.str.trim())continue;
      const x=it.transform[4],y=it.transform[5],h=Math.abs(it.height)||9;
      let r=rows.find(r=>Math.abs(r.y-y)<Math.min(3,h*.25));
      if(!r){r={y,items:[]};rows.push(r);}
      r.items.push({x,str:it.str});
    }
    return rows.sort((a,b)=>b.y-a.y).map(r=>r.items.sort((a,b)=>a.x-b.x).map(i=>i.str).join(' ')).join('\n').slice(0,60000);
  }
  async function image(doc,n){
    const p=await doc.getPage(n),v=p.getViewport({scale:1});
    const vp=p.getViewport({scale:Math.min(3.3,2800/Math.max(v.width,v.height))});
    const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.ceil(vp.width));canvas.height=Math.max(1,Math.ceil(vp.height));
    await p.render({canvasContext:canvas.getContext('2d'),viewport:vp,background:'#fff'}).promise;
    const img=new Image();await new Promise((resolve,reject)=>{img.onload=resolve;img.onerror=reject;img.src=canvas.toDataURL('image/png');});canvas.width=canvas.height=1;
    return img;
  }
  root.CVReceiptPDF={open,text,image};
})(globalThis);
