/* BIG BROTHER — Expense Recorder Mobile Wrapper V2 */
(function(){
'use strict';

const frame=document.getElementById('expenseFrame');
const boot=document.getElementById('boot');
const bootCard=document.getElementById('bootCard');

function esc(value){
  return String(value==null?'':value).replace(/[&<>"']/g,function(c){
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c];
  });
}

function showError(message){
  if(!bootCard)return;
  bootCard.innerHTML='Could not open Expense Recorder<div>'+esc(message||'Unknown error')+'</div>';
}

function collapseNote(doc){
  if(doc.getElementById('bbExpenseNoteDetails'))return;
  const note=doc.getElementById('note');
  if(!note)return;
  const field=note.closest('.field');
  if(!field)return;

  const details=doc.createElement('details');
  details.id='bbExpenseNoteDetails';
  details.className='bb-expense-note-details';
  const summary=doc.createElement('summary');
  summary.innerHTML='Note <span>Optional</span>';
  field.parentNode.insertBefore(details,field);
  details.appendChild(summary);
  details.appendChild(field);
}

function markStickyActions(doc){
  const form=doc.getElementById('expenseForm');
  if(!form)return;
  const save=doc.getElementById('saveBtn');
  const clear=doc.getElementById('clearBtn');
  if(!save||!clear)return;
  const actions=save.closest('.actions');
  if(actions&&actions.contains(clear))actions.classList.add('bb-expense-sticky-actions');
}

function inject(){
  let doc,win;
  try{
    doc=frame.contentDocument||frame.contentWindow.document;
    win=frame.contentWindow;
  }catch(error){
    showError(error.message);
    return false;
  }

  if(!doc||!doc.head||!doc.body)return false;

  if(!doc.getElementById('bb-expense-mobile-css')){
    const link=doc.createElement('link');
    link.id='bb-expense-mobile-css';
    link.rel='stylesheet';
    link.href='mobile-expense.css?v=20260916-1';
    doc.head.appendChild(link);
  }

  const form=doc.getElementById('expenseForm');
  const view=doc.getElementById('viewAddExpense');
  if(!form||!view)return false;

  doc.documentElement.classList.add('bb-expense-mobile');
  doc.body.classList.add('bb-expense-mobile-body');

  collapseNote(doc);
  markStickyActions(doc);

  if(!form.dataset.mobileControls){
    form.dataset.mobileControls='1';
    setupMobile(doc,win,form);
  }
  boot.classList.add('hide');
  frame.style.display='block';

  if(!doc.body.dataset.bbExpenseMobileWatch){
    doc.body.dataset.bbExpenseMobileWatch='1';
    new win.MutationObserver(function(){
      collapseNote(doc);
      markStickyActions(doc);
    }).observe(doc.body,{childList:true,subtree:true});
  }

  return true;
}

  /* Smart customer suggestions, using only the currently authorized/loaded rows.
     Normalized matching is deliberately NOT used for customer identity or pricing. */
  function bbCustomerSearchText(value) {
    return String(value ?? '').normalize('NFKC').toLowerCase()
      .replace(/[០-៩]/g, d => String(d.charCodeAt(0) - 0x17e0))
      .replace(/\p{Cf}/gu, '')
      .replace(/[\p{P}\p{S}\s\p{Z}]+/gu, ' ').trim();
  }

  function bbCustomerSearchParts(value) {
    const text = bbCustomerSearchText(value);
    return {compact:text.replace(/ /g,''), words:text ? text.split(' ') : []};
  }

  // Bounded optimal-string-alignment edit distance: insertion, deletion,
  // substitution or adjacent transposition. Unicode code points retain Khmer marks.
  function bbCustomerEditDistance(a, b, limit) {
    const x = Array.from(a), y = Array.from(b);
    if (Math.abs(x.length-y.length)>limit) return limit+1;
    let prev2 = null, prev = Array.from({length:y.length+1}, (_,j)=>j);
    for (let i=1;i<=x.length;i++) {
      const row = [i];
      let min = i;
      for (let j=1;j<=y.length;j++) {
        row[j]=Math.min(prev[j]+1,row[j-1]+1,prev[j-1]+(x[i-1]===y[j-1]?0:1));
        if (i>1 && j>1 && x[i-1]===y[j-2] && x[i-2]===y[j-1]) {
          row[j]=Math.min(row[j],prev2[j-2]+1);
        }
        min=Math.min(min,row[j]);
      }
      if (min>limit) return limit+1;
      prev2=prev;prev=row;
    }
    return prev[y.length];
  }

  function bbCustomerFuzzyQuality(a,b) {
    const n=Array.from(a).length, m=Array.from(b).length;
    // No fuzzy matching for short input or identifiers/phone numbers.
    if(n<5 || !/\p{L}/u.test(a) || /\p{N}/u.test(a)) return 0;
    const limit=n>=8?2:1;
    const d=bbCustomerEditDistance(a,b,limit);
    const similarity=1-d/Math.max(n,m);
    return d<=limit && similarity>=0.72 ? similarity : 0;
  }

  function bbCustomerRank(customer, query) {
    const q=query.compact;
    if(!q)return null;
    const name=bbCustomerSearchParts(customer?.name);
    const code=bbCustomerSearchParts(customer?.customerId).compact;
    const phone=bbCustomerSearchParts(customer?.phone).compact;
    const address=bbCustomerSearchParts(customer?.address).compact;
    if(name.compact===q)return {score:1000,kind:'name'};
    if(name.compact.startsWith(q))return {score:950,kind:'name'};
    if(name.words.some(w=>w.startsWith(q)))return {score:900,kind:'name'};
    if(name.compact.includes(q))return {score:850,kind:'name'};
    if(query.words.length>1 && query.words.every(w=>name.words.some(n=>n.startsWith(w))))
      return {score:875,kind:'name'};
    if(code===q || phone===q)return {score:800,kind:'detail'};
    if(code.startsWith(q) || phone.startsWith(q))return {score:780,kind:'detail'};
    if(code.includes(q) || phone.includes(q))return {score:760,kind:'detail'};

    let quality=bbCustomerFuzzyQuality(q,name.compact);
    if(query.words.length===1){
      for(const word of name.words)quality=Math.max(quality,bbCustomerFuzzyQuality(q,word));
    }else{
      // Reordered multi-word misspellings can match when each word has a
      // separate plausible counterpart. Exact/prefix words anchor the match.
      const available=name.words.slice();let total=0,matched=true,anchor=false;
      for(const word of query.words){
        let best=0,bestIndex=-1;
        for(let i=0;i<available.length;i++){
          const value=available[i];
          const score=value===word?1:value.startsWith(word)?0.99:bbCustomerFuzzyQuality(word,value);
          if(score>best){best=score;bestIndex=i;}
        }
        if(bestIndex<0){matched=false;break;}
        if(best>=0.99)anchor=true;
        total+=best;available.splice(bestIndex,1);
      }
      if(matched&&anchor)quality=Math.max(quality,total/query.words.length);
    }
    if(quality>0)return {score:600+Math.round(quality*100),kind:'fuzzy'};
    if(address.includes(q))return {score:400,kind:'address'};
    return null;
  }

function setupMobile(doc,win,form){
 const $=id=>doc.getElementById(id);
 const style=doc.createElement('style');
 style.textContent=`
 #expenseForm .grid-2{grid-template-columns:minmax(0,1fr)!important;gap:13px!important}
 #expenseForm :is(.flow-note,.payment-status-help,.rate-head){display:none!important}
 #expenseForm :is(label,.converted,.payee-selected,.rate-row strong){font-size:12px!important;line-height:1.5}
 #expenseForm :is(button,.btn){min-height:44px!important;font-size:13px!important;border-radius:9px!important;white-space:normal}
 #expenseForm .payee-add-btn{width:44px!important;min-width:44px!important;font-size:22px!important}
 #expenseForm .money-card{display:grid;grid-template-columns:112px minmax(0,1fr);align-items:center;gap:6px}
 #expenseForm .money-card>label{grid-column:1/-1} #expenseForm .money-card .hidden-select{display:none!important}
 #expenseForm .currency-row{display:flex;margin:0!important}
 #expenseForm .currency-btn{flex:1;padding:4px!important}
 #expenseForm #amount{min-height:44px!important;font-size:18px!important}
 #expenseForm .rate-card{grid-column:1/-1}
 #expenseForm .money-card:has(#currencyUSD.active) .rate-card{display:none!important}
 #expenseForm .type-btn{font-size:12px!important;line-height:1.3}
 #expenseForm .type-grid{grid-template-columns:1fr 1.35fr 1fr!important}
 #expenseForm .mobile-choice{width:100%;text-align:left;color:#153858;background:white;border:1px solid #cbd8e7;padding:10px;display:flex;align-items:center;justify-content:space-between;gap:6px;overflow-wrap:anywhere}
 .mobile-choice:after{content:'';width:7px;height:7px;flex:none;border-right:2px solid;border-bottom:2px solid;transform:rotate(45deg)}
 #expenseForm select.mobile-original{position:absolute!important;clip-path:inset(50%);width:1px!important;height:1px!important;min-height:0!important;padding:0!important;pointer-events:none}
 #expenseForm .payee-input-row{grid-template-columns:minmax(0,1fr) 44px!important}
 #expenseForm{padding-bottom:calc(70px + env(safe-area-inset-bottom))}
 #expenseChoices{width:min(96vw,520px);max-height:85dvh;box-sizing:border-box;border:0;padding:14px;border-radius:15px;color:#173858}
 #expenseChoices::backdrop{background:#0c254f88}
 #expenseChoices[open]{display:flex;flex-direction:column;gap:10px}
 #expenseChoices header{display:flex;align-items:center;justify-content:space-between}
 #expenseChoices button{min-height:44px;background:white;color:#16395b;font-size:14px;border:none;white-space:normal}
 #expenseChoices section{overflow:auto;overscroll-behavior:contain}
 #expenseChoices section button{border-bottom:1px solid #dce5ef;width:100%;text-align:left;display:grid;align-items:center;grid-template-columns:30px minmax(0,1fr) 20px;overflow-wrap:anywhere;padding:8px 2px}
 #expenseChoices [aria-pressed=true]{background:#e7f3ff;color:#1056a1}
 #expenseForm .payee-suggestions *{font-size:13px!important}
 @media(min-width:680px){#expenseForm .grid-2{grid-template-columns:repeat(2,minmax(0,1fr))!important}}
 `;
 doc.head.append(style);
 for(const [id,title] of [['addCategoryBtn','New category'],['addPayeeBtn','New payee']]){
   if($(id)){$(id).textContent='+';$(id).setAttribute('aria-label',title)}
 }
 form.querySelectorAll('.type-btn').forEach((el,i)=>el.textContent=['Operating','Non-operating','Capital'][i]);
 $('paymentStatusPaid').textContent='Paid';$('paymentStatusUnpaid').textContent='Unpaid';
 const dlg=doc.createElement('dialog');dlg.id='expenseChoices';dlg.setAttribute('aria-labelledby','expenseChoiceTitle');
 dlg.innerHTML='<header><strong id="expenseChoiceTitle"></strong><button aria-label="Close">✕</button></header><input type="search" placeholder="Search…" aria-label="Search options"><section></section>';
 doc.body.append(dlg);dlg.querySelector('button').onclick=()=>dlg.close();
 const search=dlg.querySelector('input'),list=dlg.querySelector('section');
 for(const [id,title] of [['category','Expense Category'],['paymentMethod','Payment Method'],['salesmanCashSource','Salesman / Location']]){
   const sel=$(id);if(!sel)continue;
   const btn=doc.createElement('button');btn.type='button';btn.className='mobile-choice';btn.setAttribute('aria-haspopup','dialog');
   sel.classList.add('mobile-original');sel.tabIndex=-1;sel.after(btn);
   function sync(){
     const label=sel.selectedOptions[0]?.textContent.trim()||title;
     if(btn.textContent!==label)btn.textContent=label;
     btn.disabled=sel.disabled;btn.setAttribute('aria-label',title+' · '+label);
   }
   new win.MutationObserver(sync).observe(sel,{childList:true,subtree:true,attributes:true});
   sel.addEventListener('change',sync);form.addEventListener('reset',()=>setTimeout(sync,0));
   new win.MutationObserver(sync).observe(form,{childList:true,subtree:true});
   sel.addEventListener('invalid',e=>{e.preventDefault();btn.focus();btn.click()});
   btn.onclick=()=>{
     $('expenseChoiceTitle').textContent=title;search.value='';
     function draw(){
       list.replaceChildren();const q=bbCustomerSearchParts(search.value);
       const options=Array.from(sel.options).filter(o=>o.value&&!o.disabled&&(!q.compact||bbCustomerRank({name:o.textContent},q)));
       options.forEach((o,i)=>{
         const item=doc.createElement('button');item.type='button';item.setAttribute('aria-pressed',String(o.selected));
         for(const v of [i+1,o.textContent.trim(),o.selected?'✓':'']){const span=doc.createElement('span');span.textContent=v;item.append(span)}
         item.onclick=()=>{sel.value=o.value;sel.dispatchEvent(new win.Event('change',{bubbles:true}));sync();dlg.close()};
         list.append(item);
       });
       if(!options.length)list.textContent='No matching options';
     }
     search.oninput=draw;draw();if(!dlg.open)dlg.showModal();
   };
   sync();
 }
}
function scheduleInject(){
  [60,180,450,900,1600,2600,4200].forEach(function(ms){
    setTimeout(function(){
      try{ inject(); }catch(error){ console.error('Expense Mobile inject:',error); }
    },ms);
  });
}

frame.addEventListener('load',scheduleInject);
frame.addEventListener('error',function(){showError('Could not load the live Expenses engine.')});

frame.src='index.html?embed=1&view=add-expense&mobileSkin=1&v=20261225-expense';
scheduleInject();

setTimeout(function(){
  if(!boot.classList.contains('hide')){
    const ok=inject();
    if(!ok){
      const doc=frame.contentDocument;
      const text=(doc&&doc.body&&doc.body.innerText||'').trim();
      if(text&&/error|denied|expired|failed|sign in/i.test(text)) showError(text.slice(0,280));
    }
  }
},6500);

})();
