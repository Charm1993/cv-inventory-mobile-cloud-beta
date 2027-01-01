/* CV invoice PDF: compact selectable text, US letter, purple branded layout.
   No CDN, browser print dialog, public links or network dependency. */
(function(root){
'use strict';
const purple=[.553,.169,.776], dark=[.141,.102,.169], mid=[.435,.392,.459], light=[.961,.945,.973], white=[1,1,1];
const cp1252={'€':128,'‚':130,'ƒ':131,'„':132,'…':133,'†':134,'‡':135,'ˆ':136,'‰':137,'Š':138,'‹':139,'Œ':140,'Ž':142,'‘':145,'’':146,'“':147,'”':148,'•':149,'–':150,'—':151,'˜':152,'™':153,'š':154,'›':155,'œ':156,'ž':158,'Ÿ':159};
const bytes=s=>Uint8Array.from(s,c=>c.charCodeAt(0)&255);
const from64=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
function to64(a){let s='';for(let i=0;i<a.length;i+=8192)s+=String.fromCharCode(...a.subarray(i,i+8192));return btoa(s);}
function literal(v){
  let result='';
  for(const c of String(v??'').normalize('NFC')){
    let b=cp1252[c]??c.codePointAt(0);
    if(b===9)b=32;
    if(b<32||b>255)b=63;
    result+=(b===40||b===41||b===92)?'\\'+String.fromCharCode(b):b>=127?'\\'+b.toString(8).padStart(3,'0'):String.fromCharCode(b);
  }
  return '('+result+')';
}
function wrap(v,max){
  let lines=[];
  for(const para of String(v??'').split(/\r?\n/)){
    if(!para){lines.push('');continue;}
    let current='';
    for(const word0 of para.trim().split(/\s+/)){
      let word=word0;
      if(word.length>max){if(current){lines.push(current);current='';}while(word.length>max){lines.push(word.slice(0,max));word=word.slice(max);}}
      if(!word)continue;
      if(current&&current.length+word.length+1>max){lines.push(current);current=word;}
      else current+=(current?' ':'')+word;
    }
    if(current)lines.push(current);
  }
  return lines.length?lines:[''];
}
const money=x=>new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(Number(x||0));
const n=x=>Number(x||0);
const safeDate=x=>String(x||'-');
function makePdf(p){
  if(!p||!p.business||!p.customer||!Array.isArray(p.items)||!p.items.length)throw new Error('Invoice snapshot incomplete.');
  const pages=[];let ops=[],y=0, page=0;
  const setColor=c=>c.join(' ');
  function rect(x,y,w,h,color){ops.push(setColor(color)+' rg '+[x,y,w,h].map(z=>z.toFixed(2)).join(' ')+' re f');}
  function rule(x,y,w){ops.push('0.86 0.82 0.88 RG 0.5 w '+x+' '+y+' m '+(x+w)+' '+y+' l S');}
  function text(x,y,value,size=10,bold=false,color=dark){
    ops.push('BT /'+(bold?'F2':'F1')+' '+size+' Tf '+setColor(color)+' rg 1 0 0 1 '+x.toFixed(2)+' '+y.toFixed(2)+' Tm '+literal(value)+' Tj ET');
  }
  function right(x,y,value,size=10,bold=false,color=dark){
    const w=String(value??'').split('').reduce((a,c)=>a+(/[ilI1.,:]/.test(c)?.4:/[MW@]/.test(c)?.86:.57),0)*size;
    text(Math.max(36,x-w),y,value,size,bold,color);
  }
  let logo=null;
  if(p.business.logo?.jpeg){
    const l=p.business.logo;
    if(Number.isInteger(l.width)&&Number.isInteger(l.height)&&l.width>0&&l.height>0&&l.width<=360&&l.height<=360){
      const b=from64(l.jpeg);if(b.length<200000&&b[0]===255&&b[1]===216)logo={...l,data:b};
    }
  }
  function closePage(){
    rule(40,31,532);
    text(40,18,String(p.invoice_number)+' | Revision '+p.revision,8,false,mid);
    right(570,18,'Page '+page,8,false,mid);
    pages.push(ops.join('\n'));ops=[];
  }
  function newPage(first=false){
    if(page)closePage();page++;
    if(first){
      let leftX=40;
      if(logo){
        const f=Math.min(60/logo.width,60/logo.height);ops.push('q '+(logo.width*f).toFixed(2)+' 0 0 '+(logo.height*f).toFixed(2)+' 40 '+(745-logo.height*f).toFixed(2)+' cm /Logo Do Q');leftX=112;
      }
      let ly=746;
      for(const line of wrap(p.business.name,leftX===112?23:31)){text(leftX,ly,line,15,true);ly-=18;}
      for(const detail of (p.business.lines||[]))for(const line of wrap(detail,leftX===112?40:51)){text(leftX,ly,line,9,false,mid);ly-=12;}
      right(570,744,'INVOICE',26,true,purple);
      let ry=716;
      for(const line of wrap(p.invoice_number,30)){right(570,ry,line,10,true);ry-=13;}
      for(const line of ['Revision '+p.revision,'Invoice date: '+safeDate(p.invoice_date),'Due date: '+safeDate(p.due_date),'Status: '+(n(p.balance)<=0?'PAID':n(p.paid)>0?'PARTIAL':'DUE')]){
        right(570,ry,line,10,false);ry-=14;
      }
      y=Math.min(ly-12,ry-12,670);
    }else{
      text(40,751,wrap(p.business.name,55)[0],12,true,purple);
      right(570,733,'Invoice '+p.invoice_number,9,false,mid);
      y=715;
    }
  }
  function space(required){if(y-required<52)newPage(false);}
  function paragraph(value,{size=10,bold=false,color=dark,width=70}={}){
    for(const line of wrap(value,width)){space(size+5);text(40,y,line,size,bold,color);y-=size+4;}
  }
  newPage(true);
  rect(40,y-20,532,20,light);text(48,y-13,'BILL TO',9,true,purple);text(330,y-13,'ORDER DETAILS',9,true,purple);y-=35;
  let bill=[p.customer.name||'Walk-in',p.customer.address,[p.customer.city,p.customer.state,p.customer.postal_code].filter(Boolean).join(' '),p.customer.phone,p.customer.email].filter(Boolean);
  let details=['Standard order','Order date: '+safeDate(p.order_date),'Mobile order: '+p.order_number,'Order status: Pending'];
  let start=y,billY=y,detailsY=y;
  for(const line of bill.flatMap(v=>wrap(v,43))){if(billY<60){y=billY;newPage(false);billY=y;}text(48,billY,line,10);billY-=14;}
  // Details can be shown after bill lines when address was unusually long.
  if(billY>60&&start-billY<300){
    detailsY=start;
    for(const v of details)for(const line of wrap(v,35)){text(330,detailsY,line,10);detailsY-=14;}
    y=Math.min(billY,detailsY)-15;
  }else{
    y=billY-8;for(const v of details)paragraph(v,{size:10,width:65});
  }
  function itemHeader(){
    space(27);rect(40,y-20,532,20,purple);
    text(48,y-13,'Description',10,true,white);right(430,y-13,'Qty',10,true,white);right(498,y-13,'Unit Price',10,true,white);right(564,y-13,'Amount',10,true,white);y-=24;
  }
  itemHeader();
  for(let idx=0;idx<p.items.length;idx++){
    const i=p.items[idx];let a=wrap(i.description,50),first=true;
    while(a.length){
      if(y<83){newPage(false);itemHeader();}
      const room=Math.max(1,Math.floor((y-55-10)/13)),part=a.splice(0,room),h=Math.max(26,part.length*13+8);
      rect(40,y-h,532,h,idx%2?light:white);let cy=y-13;
      for(const line of part){text(48,cy,line,10);cy-=13;}
      if(first){right(430,y-13,String(i.quantity),10);right(498,y-13,money(i.unit_price),10);right(564,y-13,money(n(i.quantity)*n(i.unit_price)),10);}
      rule(40,y-h,532);y-=h;first=false;
    }
  }
  y-=22;space(137);
  const totals=[['Subtotal',money(p.subtotal)],['Discount','- '+money(p.discount)],[(p.tax_mode==='included'?'Sales Tax (included)':'Sales Tax'),money(p.tax)],['Total',money(p.total)],['Payments','- '+money(p.paid)],['Balance Due',money(p.balance)]];
  for(let i=0;i<totals.length;i++){
    if(i===3||i===5)rule(330,y+10,242);
    text(330,y,totals[i][0],10,i===3||i===5,i===5?purple:dark);
    right(565,y,totals[i][1],11,i===3||i===5,i===5?purple:dark);y-=19;
  }
  if(p.tax_mode==='included'&&n(p.tax)>0){paragraph('Sales tax is included in the listed prices. Included tax: '+money(p.tax)+' at '+p.tax_rate+'%.',{size:9,color:mid});}
  if(n(p.paid)>0){y-=12;space(38);paragraph('PAYMENT HISTORY',{size:10,bold:true,color:purple});paragraph(safeDate(p.order_date)+'  |  '+(p.deposit_method||'Other')+'  |  Deposit '+money(p.paid));}
  if(p.notes){y-=12;space(38);paragraph('ORDER NOTES',{size:10,bold:true,color:purple});paragraph(p.notes);}
  if(p.business.footer){y-=15;paragraph(p.business.footer,{size:9,color:mid});}
  closePage();
  // ASCII PDF commands and WinAnsi strings; JPEG is embedded as binary.
  const objs=[null],add=(b)=>{objs.push(typeof b==='string'?bytes(b):b);return objs.length-1;};
  const catalog=add(''),tree=add(''),font1=add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'),font2=add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const concat=(arr)=>{const a=new Uint8Array(arr.reduce((s,b)=>s+b.length,0));let off=0;for(const b of arr){a.set(b,off);off+=b.length;}return a;};
  let imageId=null;
  if(logo)imageId=add(concat([bytes('<< /Type /XObject /Subtype /Image /Width '+logo.width+' /Height '+logo.height+' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length '+logo.data.length+' >>\nstream\n'),logo.data,bytes('\nendstream')]));
  let kids=[];
  for(const commands of pages){
    const content=bytes(commands), stream=add(concat([bytes('<< /Length '+content.length+' >>\nstream\n'),content,bytes('\nendstream')]));
    kids.push(add('<< /Type /Page /Parent '+tree+' 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 '+font1+' 0 R /F2 '+font2+' 0 R >> '+(imageId?' /XObject << /Logo '+imageId+' 0 R >>':'')+' >> /Contents '+stream+' 0 R >>'));
  }
  objs[catalog]=bytes('<< /Type /Catalog /Pages '+tree+' 0 R >>');
  objs[tree]=bytes('<< /Type /Pages /Count '+kids.length+' /Kids ['+kids.map(k=>k+' 0 R').join(' ')+'] >>');
  const header=bytes('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');let chunks=[header],offset=header.length,offsets=[0];
  for(let i=1;i<objs.length;i++){let b=concat([bytes(i+' 0 obj\n'),objs[i],bytes('\nendobj\n')]);offsets.push(offset);chunks.push(b);offset+=b.length;}
  chunks.push(bytes('xref\n0 '+objs.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(o=>String(o).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+objs.length+' /Root '+catalog+' 0 R >>\nstartxref\n'+offset+'\n%%EOF\n'));
  const result=concat(chunks);
  if(result.length>2097152)throw new Error('PDF exceeds the 2 MB relay limit. Contact the PC to review this invoice.');
  return result;
}
root.CVInvoicePDF={makePdf,to64,from64};
if(typeof module!=='undefined'&&module.exports)module.exports=root.CVInvoicePDF;
})(typeof globalThis!=='undefined'?globalThis:this);
