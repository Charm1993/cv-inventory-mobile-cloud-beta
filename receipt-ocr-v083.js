/* Receipt candidate parser. Never guesses missing quantities, costs or SKU. */
(function(root){
  'use strict';
  const MONEY='\\$?([0-9]{1,7}(?:\\.[0-9]{2}))';
  const LINE=new RegExp('^(.+?)\\s+(?:QTY\\s*[:=]?\\s*)?([1-9][0-9]{0,4})\\s*(?:[xX×]|@|EA\\s*@)\\s*'+MONEY+'\\s*(?:=\\s*|TOTAL\\s*[:=]?\\s*)?'+MONEY+'\\s*$','i');
  const SKU=/^(?:SKU\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9_.-]{0,79})|((?=[A-Za-z0-9_.-]*[0-9-])[A-Za-z0-9][A-Za-z0-9_.-]{2,79}))(?:\s+|$)/i;
  const TOTAL=new RegExp('^(SUB\\s*TOTAL|ITEM\\(S\\)\\s*SUBTOTAL|ITEMS?\\s+SUBTOTAL|TOTAL BEFORE TAX|SALES\\s+TAX(?:\\s+[0-9]+(?:\\.[0-9]+)?\\s*%)?|ESTIMATED TAX(?: TO BE COLLECTED)?|TAX|SHIPPING(?:\\s*(?:&|AND)\\s*HANDLING|\\s+(?:COST|CHARGE[S]?|FEE[S]?|TOTAL))?|FREE SHIPPING|SHIPPING DISCOUNT|DISCOUNT|GRAND\\s+TOTAL|TOTAL(?:\\s+PAID)?|AMOUNT\\s+DUE)\\s*[:=]?\\s*(-?)'+MONEY+'\\s*$','i');
  const PRODUCT=new RegExp('^(.+?\\S)\\s+([0-9]{8,14})(?:\\s+'+MONEY+')?\\s*$');
  const DETAIL=new RegExp('^(?:(?:REG|REGULAR)\\s+'+MONEY+'\\s+)?(?:QTY\\s*[:=]?\\s*)?([1-9][0-9]{0,4})(?:\\.0+)?\\s*(?:@|[xX×])\\s*'+MONEY+'\\s*(?:=\\s*'+MONEY+')?\\s*$','i');
  const NOISY=/^(.+?\S)\s+([0-9]{8,14})\s+(.+)$/;
  const EXCLUDE=/^(?:ORDER\b|INVOICE\b|ACCOUNT\b|CARD\b|PAYMENT\b|AUTH(?:ORIZATION)?\b|APPROVAL\b|TRANSACTION\b|SUBTOTAL\b|TOTAL\b|TAX\b|SALES\s+TAX\b|SHIPPING\b|DISCOUNT\b|YOU SAVED\b|ITEM INFORMATION\b|PURCHASE SUMMARY\b)/i;
  const ITEMS_HEADING=/^(?:ITEMS|ITEM\(S\)|PRODUCTS)\s*:\s*$/i;
  const BULLET=/^[-•*]\s+(.+)$/;
  const CODE_TOKEN='[A-Za-z0-9][A-Za-z0-9_.-]{0,79}';
  const ITEM_CODE=new RegExp('^(.*?)\\s*(?:[|]\\s*)?(?:\\bITEM\\s*(?:#|NO\\.?|NUMBER)|\\bSKU)\\s*:?\\s*('+CODE_TOKEN+')?\\s*$','i');
  const ONLINE_DETAIL=new RegExp('^(?:QTY|QUANTITY)\\s*[:=]\\s*([1-9][0-9]{0,4})\\s*(?:[|;,]\\s*)?(UNIT\\s+PRICE|PRICE)\\s*[:=]\\s*'+MONEY+'(?:\\s*(?:[|;,]\\s*)?(?:LINE\\s+TOTAL|EXTENDED\\s+(?:PRICE|TOTAL))\\s*[:=]\\s*'+MONEY+')?\\s*$','i');
  const ONLINE_EXT=new RegExp('^(?:LINE\\s+TOTAL|EXTENDED\\s+(?:PRICE|TOTAL))\\s*[:=]\\s*'+MONEY+'\\s*$','i');
  function onlineItem(src,start){
    const first=BULLET.exec(src[start].line);if(!first)return null;
    const desc=[];let sku='',j=start;
    for(let k=start;k<Math.min(src.length,start+5);k++){
      const line=k===start?first[1]:src[k].line;
      if(k>start&&(BULLET.test(line)||TOTAL.test(line)||EXCLUDE.test(line)||ITEMS_HEADING.test(line)))break;
      const code=ITEM_CODE.exec(line);
      if(code){
        const part=code[1].replace(/[ |]+$/,'');if(part)desc.push(part);
        sku=code[2]||'';j=k+1;
        if(!sku&&src[j]&&new RegExp('^'+CODE_TOKEN+'$').test(src[j].line)&&!EXCLUDE.test(src[j].line)){sku=src[j].line;j++;}
        break;
      }
      if(/^(?:QTY|QUANTITY|PRICE)\b/i.test(line))break;
      desc.push(line);
    }
    if(!sku||!desc.length)return null;
    const description=desc.join(' '),detail=src[j]&&ONLINE_DETAIL.exec(src[j].line);
    if(!detail)return {end:j,sku,description,valid:false,computed:false};
    const quantity=Number(detail[1]),unit_cents=cents(detail[3]);j++;
    let explicit=detail[4]?cents(detail[4]):null;
    const separate=src[j]&&ONLINE_EXT.exec(src[j].line);
    if(separate){
      const other=cents(separate[1]);j++;
      if(explicit!==null&&other!==explicit)return {end:j,sku,description,valid:false,computed:false};
      explicit=other;
    }
    const total_cents=explicit===null?quantity*unit_cents:explicit;
    const valid=unit_cents<=10000000&&quantity*unit_cents===total_cents&&(quantity===1||detail[2].toLowerCase().startsWith('unit')||explicit!==null);
    return {end:j,sku,description,quantity,unit_cents,total_cents,valid,computed:explicit===null};
  }
  const cents=s=>Math.round(Number(s)*100);
  function normalizeReceiptText(text){
    text=String(text).replace(/\r/g,'');
    text=text.replace(/^([ \t]*Estimated tax to be)[ \t]*\n[ \t]*collected\s*:/gim,'Estimated tax to be collected:');
    text=text.replace(/^\s*Estimated tax to be[ \t]+(\$[0-9]+\.[0-9]{2})[ \t]*\n[ \t]*collected\s*:[ \t]*$/gim,'Estimated tax to be collected: $1');
    const labels='(?:Item\\(s\\) Subtotal|Shipping & Handling|Shipping and Handling|Total before tax|Estimated tax to be collected|Grand Total|Subtotal|Sales Tax|Tax|Discount|Shipping|Total)';
    text=text.replace(new RegExp('^([ \\t]*'+labels+'\\s*:)[ \\t]*\\n[ \\t]*(-?\\$[0-9]+\\.[0-9]{2})[ \\t]*$','gim'),'$1 $2');
    if(/\border summary\b/i.test(text)&&/\bsold by\s*:/i.test(text))text=text.replace(new RegExp('^.*?\\b('+labels+'\\s*:\\s*-?\\$[0-9]+\\.[0-9]{2})[ \\t]*$','gim'),'$1');
    return text;
  }
  function amazonHints(src,result){
    const lines=src.map(x=>x.line);
    if(!lines.some(l=>/\border summary\b/i.test(l)))return;
    const sold=lines.map((l,i)=>/^\(?\s*Sold by\s*:/i.test(l)?i:-1).filter(i=>i>=0),subtotal=result.fees.subtotal;
    for(const i of sold){
      const desc=[];let start=i,end=i+1;
      for(let k=i-1;k>Math.max(-1,i-5);k--){const l=lines[k];if(EXCLUDE.test(l)||TOTAL.test(l)||/^(?:Delivered|Arriving|Your package|Return|Sold by|Order summary|View|Buy again|Track package|Get product support)\b/i.test(l)||!/[A-Za-z]{2}/.test(l))break;desc.unshift(l);start=k;}
      if(!desc.length||result.lines.some(x=>x.description.trim().toLowerCase()===desc.join(' ').trim().toLowerCase()))continue;
      const prices=[],qtys=[];
      for(let j=i+1;j<Math.min(i+8,lines.length);j++){
        const l=lines[j];if(TOTAL.test(l)||/^(?:Delivered|Arriving|Sold by|Order summary|Your package)\b/i.test(l))break;
        const m=/^\$([0-9]{1,7}\.[0-9]{2})$/.exec(l),q=/^(?:(?:Qty|Quantity)\s*[:=]\s*)?([1-9][0-9]{0,4})$/i.exec(l),pair=/^([1-9][0-9]{0,4})\s+\$([0-9]{1,7}\.[0-9]{2})$/.exec(l),qr=/^([1-9][0-9]{0,4})\s+(?:Return|Eligible)\b/i.exec(l);
        if(m)prices.push(cents(m[1]));if(q)qtys.push(Number(q[1]));if(pair){qtys.push(Number(pair[1]));prices.push(cents(pair[2]));}if(qr)qtys.push(Number(qr[1]));
        if(m||q||pair||qr||/^(Return|Eligible)/i.test(l))end=j+1;else break;
      }
      const unit=prices.length===1?prices[0]:null;let qty=qtys.length===1?qtys[0]:null;
      const hint={sku:'',description:desc.join(' '),raw:src.slice(start,end).map(x=>x.raw).join('\n'),amazon:true};
      if(unit!==null&&unit>0&&unit<=10000000){
        hint.suggested_unit_cents=unit;
        if(qty===null&&sold.length===1&&!result.lines.length&&subtotal&&subtotal%unit===0&&subtotal/unit>=1&&subtotal/unit<=99999){qty=subtotal/unit;hint.inferred_qty=true;}
        if(qty&&qty<=99999){hint.suggested_qty=qty;hint.suggested_total_cents=qty*unit;}
      }
      result.hints.push(hint);result.warnings.push('Amazon product found. Verify the quantity, price and exact item against the receipt before adding.');
    }
  }
  function parse(text){
    const result={lines:[],fees:{},warnings:[],unparsed:[],hints:[]},f=result.fees,credits=[];
    let shippingSeen=false,inItems=false;
    const src=normalizeReceiptText(text).split(/\r?\n/).slice(0,500).map((raw,i)=>({raw,n:i+1,line:raw.trim().replace(/\s+/g,' ')})).filter(x=>x.line);
    const fee=(k,v,n)=>{if(Object.hasOwn(f,k)){result.warnings.push('Line '+n+': repeated '+k+'; verify manually.');f[k]=null;}else f[k]=v;};
    const add=(sku,description,quantity,unit_cents,total_cents,raw,n)=>{
      if(unit_cents>10000000||quantity*unit_cents!==total_cents){result.warnings.push('Line '+n+': quantity × unit price differs from printed total; not imported.');result.unparsed.push(raw);return;}
      if(!sku)result.warnings.push('Line '+n+': no explicit SKU; choose item manually.');
      result.lines.push({sku,description:description||sku,quantity,unit_cents,total_cents,raw});
    };
    for(let i=0;i<src.length;i++){
      const {n,raw,line}=src[i];
      if(ITEMS_HEADING.test(line)){inItems=true;continue;}
      if(inItems){
        const item=onlineItem(src,i);
        if(item){
          const block=src.slice(i,item.end).map(x=>x.raw).join('\n');i=item.end-1;
          if(item.valid){
            add(item.sku,item.description,item.quantity,item.unit_cents,item.total_cents,block,n);
            result.lines.at(-1).computed_total=item.computed;
          }else{
            result.hints.push({sku:item.sku,description:item.description,raw:block});
            result.unparsed.push(block);result.warnings.push('Line '+n+': online item price or quantity needs verification.');
          }
          continue;
        }
        inItems=false;
      }
      let m=TOTAL.exec(line);
      if(m){
        const name=m[1].toLowerCase().replace(/ /g,''),val=cents(m[3]);let k;
        if(['freeshipping','shippingdiscount'].includes(name)){credits.push(m[2]?val:null);continue;}
        if(name==='totalbeforetax')continue;
        if(name.startsWith('salestax')||name.startsWith('estimatedtax')||name==='tax')k='tax';
        else if(['subtotal','item(s)subtotal','itemsubtotal','itemssubtotal'].includes(name))k='subtotal';
        else if(name.startsWith('shipping')){k='shipping';shippingSeen=true;}
        else if(name==='discount')k='discount';else k='total';
        if(m[2]&&k!=='discount'){f[k]=null;result.warnings.push('Line '+n+': negative '+k+'; verify manually.');}else fee(k,val,n);
        continue;
      }
      m=LINE.exec(line);
      if(m&&!EXCLUDE.test(line)){
        const id=SKU.exec(m[1]),sku=id?(id[1]||id[2]):'',description=(id?m[1].slice(id[0].length):m[1]).trim();
        add(sku,description,Number(m[2]),cents(m[3]),cents(m[4]),raw,n);continue;
      }
      const product=!EXCLUDE.test(line)&&PRODUCT.exec(line),noisy=!EXCLUDE.test(line)&&NOISY.exec(line);
      if(product||noisy){
        const detail=src[i+1]&&DETAIL.exec(src[i+1].line),[,desc,barcode]=product||noisy;
        if(product&&detail){
          const qty=Number(detail[2]),unit=cents(detail[3]),explicit=detail[4]?cents(detail[4]):null,ext=product[3]?cents(product[3]):explicit;
          if(ext!==null&&(explicit===null||explicit===ext)&&qty*unit===ext&&unit<=10000000){add(barcode,desc,qty,unit,ext,raw+'\n'+src[i+1].raw,n);i++;continue;}
        }
        result.hints.push({sku:barcode,description:desc,raw:raw+(detail?'\n'+src[i+1].raw:'')});
      }
      result.unparsed.push(raw);
    }
    if(credits.length){
      if(!shippingSeen||f.shipping==null||credits.length!==1||credits[0]==null||credits[0]>f.shipping){f.shipping=null;result.warnings.push('Shipping credit unclear; verify net shipping manually.');}
      else f.shipping-=credits[0];
    }
    amazonHints(src,result);
    const sub=result.lines.reduce((sum,l)=>sum+l.total_cents,0);
    if(f.subtotal!=null&&f.subtotal!==sub)result.warnings.push('Parsed items do not match printed subtotal.');
    if(f.total!=null){
      const delta=f.total-(sub+(f.tax||0)+(f.shipping||0)-(f.discount||0));
      if(delta)result.warnings.push('Parsed items and fees do not reconcile with printed total: $'+(Math.abs(delta)/100).toFixed(2)+' '+(delta>0?'unaccounted for.':'above printed total.')+' Verify missing or misread charges; no fee inferred.');
    }
    if(f.total==null)result.warnings.push('No unambiguous printed total; verify manually.');
    if(result.hints.length)result.warnings.push('Incomplete receipt items need correction. Use the item hints below; do not guess missing quantities or prices.');
    if(result.unparsed.length)result.warnings.push(result.unparsed.length+' non-empty line(s) not parsed; inspect raw text.');
    if(!result.lines.length)result.warnings.push('No fully evidenced quantity / unit cost / line total rows. Correct raw text or enter manually.');
    result.subtotal=sub;return result;
  }
  root.CVReceiptOCR={parse};
  if(typeof module!=='undefined')module.exports={parse};
})(typeof globalThis!=='undefined'?globalThis:this);
