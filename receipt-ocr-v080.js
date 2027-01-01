/* Receipt candidate parser. Never guesses missing quantities, costs or SKU. */
(function(root){
  'use strict';
  const MONEY='\\$?([0-9]{1,7}(?:\\.[0-9]{2}))';
  const LINE=new RegExp('^(.+?)\\s+(?:QTY\\s*[:=]?\\s*)?([1-9][0-9]{0,4})\\s*(?:[xX×]|@|EA\\s*@)\\s*'+MONEY+'\\s*(?:=\\s*|TOTAL\\s*[:=]?\\s*)?'+MONEY+'\\s*$','i');
  const SKU=/^(?:SKU\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9_.-]{0,79})|((?=[A-Za-z0-9_.-]*[0-9-])[A-Za-z0-9][A-Za-z0-9_.-]{2,79}))(?:\s+|$)/i;
  const TOTAL=new RegExp('^(SUB\\s*TOTAL|SALES\\s+TAX|TAX|SHIPPING|DISCOUNT|GRAND\\s+TOTAL|TOTAL(?:\\s+PAID)?|AMOUNT\\s+DUE)\\s*[:=]?\\s*(-?)'+MONEY+'\\s*$','i');
  const cents=s=>Math.round(Number(s)*100);
  function parse(text){
    const result={lines:[],fees:{},warnings:[],unparsed:[]};
    String(text).split(/\r?\n/).slice(0,500).forEach((raw,i)=>{
      const line=raw.trim().replace(/\s+/g,' '),n=i+1;if(!line)return;
      let m=TOTAL.exec(line);
      if(m){
        const key=({subtotal:'subtotal',salestax:'tax',tax:'tax',shipping:'shipping',discount:'discount',grandtotal:'total',total:'total',totalpaid:'total',amountdue:'total'})[m[1].toLowerCase().replace(/ /g,'')];
        if((m[2]&&key!=='discount')||Object.hasOwn(result.fees,key)){result.warnings.push('Line '+n+': repeated or negative '+key+'; verify manually.');result.fees[key]=null;}
        else result.fees[key]=cents(m[3]);return;
      }
      m=LINE.exec(line);
      if(m){
        const id=SKU.exec(m[1]),sku=id?(id[1]||id[2]):'',description=(id?m[1].slice(id[0].length):m[1]).trim()||sku,quantity=Number(m[2]),unit_cents=cents(m[3]),total_cents=cents(m[4]);
        if(unit_cents>10000000||quantity*unit_cents!==total_cents){result.warnings.push('Line '+n+': quantity × unit price differs from printed total; not imported.');result.unparsed.push(raw);return;}
        if(!sku)result.warnings.push('Line '+n+': no explicit SKU; choose item manually.');
        result.lines.push({sku,description,quantity,unit_cents,total_cents,raw});
      }else result.unparsed.push(raw);
    });
    const f=result.fees,sub=result.lines.reduce((sum,l)=>sum+l.total_cents,0);
    if(f.subtotal!=null&&f.subtotal!==sub)result.warnings.push('Parsed items do not match printed subtotal.');
    if(f.total!=null&&f.total!==sub+(f.tax||0)+(f.shipping||0)-(f.discount||0))result.warnings.push('Parsed items and fees do not reconcile with printed total.');
    if(f.total==null)result.warnings.push('No unambiguous printed total; verify manually.');
    if(result.unparsed.length)result.warnings.push(result.unparsed.length+' non-empty line(s) not parsed; inspect raw text.');
    if(!result.lines.length)result.warnings.push('No fully evidenced quantity / unit cost / line total rows. Correct raw text or enter manually.');
    result.subtotal=sub;return result;
  }
  root.CVReceiptOCR={parse};
  if(typeof module!=='undefined')module.exports={parse};
})(typeof globalThis!=='undefined'?globalThis:this);
