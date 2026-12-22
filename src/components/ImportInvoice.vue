<script setup>
import {ref,computed,onMounted,onUnmounted} from 'vue';import {useRouter} from 'vue-router';import Modal from './Modal.vue';import Icon from './Icon.vue';import {api,mutate} from '../lib/api.js';import {money,today,addDays} from '../lib/format.js';import {invoiceImportSchema,lineSchema,labels} from '../../shared/contracts.js';import {eurosToCents,totals} from '../../shared/money.js';
const router=useRouter();
const open=ref(false),step=ref('pick'),error=ref(''),busy=ref(false),over=ref(false),queue=ref([]),url=ref(''),fileName=ref(''),detected=ref(null),form=ref(null),clients=ref([]),saved=ref(null),input=ref();
let run=0;
const names={reference:'numéro',client:'client',issuedDate:'date d’émission',dueDate:'échéance',total:'montant'};
const missing=key=>detected.value?.missing.includes(key);
const euros=c=>(c/100).toFixed(2).replace('.',',');
const lines=computed(()=>{try{return form.value.items.map((i,position)=>lineSchema.parse({...i,quantityMilli:Math.round(Number(String(i.qty).replace(',','.'))*1000),unitCents:eurosToCents(String(i.unit).replace(/\s/g,'')),vatBps:eurosToCents(String(i.vat)),position}));}catch{return null;}});
const computedTotal=computed(()=>{try{return lines.value?totals(lines.value).total:null;}catch{return null;}});
const readTotal=computed(()=>detected.value?.totalTtcCents??detected.value?.totalHtCents);
// Un écart d'arrondi reste au montant imprimé sur le PDF.
const total=computed(()=>computedTotal.value!==null&&readTotal.value!==undefined&&Math.abs(readTotal.value-computedTotal.value)<=lines.value.length?readTotal.value:computedTotal.value);
const mismatch=computed(()=>total.value!==null&&readTotal.value!==undefined&&total.value!==readTotal.value);
function reset(){run++;if(url.value)URL.revokeObjectURL(url.value);url.value='';detected.value=null;form.value=null;saved.value=null;error.value='';step.value='pick';}
function close(){if(busy.value)return;reset();queue.value=[];open.value=false;}
function show(){reset();open.value=true;}
defineExpose({show});
function add(files){const list=[...files];if(!list.length)return;if(!open.value)show();queue.value.push(...list);if(step.value==='pick'||step.value==='done')next();}
async function next(){const file=queue.value.shift();reset();if(!file)return;
  if(file.size>10*1024*1024){error.value=`« ${file.name} » dépasse 10 Mo.`;return;}
  const current=run;step.value='loading';fileName.value=file.name;
  try{const data=new FormData();data.append('file',file);
    const [r,l]=await Promise.all([api('/invoices/import/parse',{method:'POST',body:data}),api('/lookups')]);
    if(current!==run)return;
    detected.value=r;clients.value=l.clients;url.value=URL.createObjectURL(new Blob([file],{type:'application/pdf'}));
    const issued=r.issuedDate||today(),c=r.client||{};
    form.value={reference:r.reference||'',clientId:r.suggestedClientId||(c.name?'new':''),newClient:{name:c.name||'',email:c.email||'',address:c.address||'',phone:c.phone||'',siret:c.siret||''},issuedDate:issued,dueDate:r.dueDate||addDays(issued,30),title:r.title||(r.reference?`Facture ${r.reference}`:''),
      items:(r.items.length?r.items:[{name:'Prestation',description:'',quantityMilli:1000,unitCents:0,vatBps:0}]).map(i=>({...i,qty:String(i.quantityMilli/1000).replace('.',','),unit:i.unitCents?euros(i.unitCents):'',vat:String(i.vatBps/100)})),
      paid:false,paidDate:today(),method:'transfer',paidAmount:''};
    step.value='form';
  }catch(e){if(current!==run)return;step.value='pick';error.value=`« ${file.name} » : ${e.message}`;}
}
function choose(e){add(e.target.files);e.target.value='';}
function addLine(){form.value.items.push({name:'',description:'',qty:'1',unit:'',vat:'0',discountBps:0});}
async function save(){error.value='';const f=form.value;
  try{if(!lines.value||total.value===null)throw new Error('Vérifiez les lignes : désignation, quantité (1000 maximum) et prix.');
    if(!f.clientId)throw new Error('Choisissez un client.');
    const body={fileToken:detected.value.fileToken,reference:f.reference,issuedDate:f.issuedDate,dueDate:f.dueDate,title:f.title,items:lines.value,totalCents:total.value,paid:f.paid,
      ...(f.clientId==='new'?{newClient:{...f.newClient,siret:f.newClient.siret.replace(/\s/g,'')}}:{clientId:f.clientId}),
      ...(f.paid?{paidDate:f.paidDate,method:f.method,paidAmountCents:f.paidAmount?eurosToCents(f.paidAmount.replace(/\s/g,'')):total.value}:{})};
    const check=invoiceImportSchema.safeParse(body);
    if(!check.success){const fields={reference:'Numéro','newClient.name':'Nom du client','newClient.email':'Email du client (obligatoire pour créer un client)','newClient.siret':'SIRET',title:'Objet',issuedDate:'Date d’émission',dueDate:'Échéance',paidDate:'Date du paiement'};const issue=check.error.issues[0],key=issue.path.join('.');throw new Error(`${fields[key]||key} : ${issue.code==='custom'?issue.message:'à compléter ou corriger.'}`);}
    busy.value=true;saved.value=await mutate('/invoices/import','POST',body,'Facture importée.');step.value='done';
  }catch(e){error.value=e.message;}finally{busy.value=false;}
}
function view(){const id=saved.value.id;close();router.push('/invoices/'+id);}
const hasFiles=e=>e.dataTransfer?.types.includes('Files');
function dragover(e){if(!hasFiles(e))return;e.preventDefault();over.value=true;}
function dragleave(e){if(!e.relatedTarget)over.value=false;}
function drop(e){if(!hasFiles(e))return;e.preventDefault();over.value=false;add(e.dataTransfer.files);}
const listeners={dragover,dragleave,drop};
onMounted(()=>Object.entries(listeners).forEach(([k,v])=>window.addEventListener(k,v)));
onUnmounted(()=>{Object.entries(listeners).forEach(([k,v])=>window.removeEventListener(k,v));if(url.value)URL.revokeObjectURL(url.value);});
</script>
<template>
<p class="section-note" :style="{marginBottom:'18px',borderColor:over?'var(--accent)':''}">{{over?'Déposez le PDF pour importer la facture.':'Une facture faite ailleurs ? Glissez son PDF sur cette page pour l’importer.'}}</p>
<Modal :open="open" title="IMPORTER UNE FACTURE." wide @close="close">
  <p v-if="error&&step!=='form'" class="form-error">{{error}}</p>
  <template v-if="step==='pick'"><p class="muted">Déposez un ou plusieurs PDF (10 Mo maximum chacun). Ils sont lus puis vérifiés un par un.</p><input ref="input" type="file" accept="application/pdf,.pdf" multiple hidden @change="choose"><div class="form-actions"><button type="button" class="btn" @click="close">Annuler</button><button type="button" class="btn primary" @click="input.click()"><Icon name="Upload"/>Choisir un PDF</button></div></template>
  <p v-else-if="step==='loading'" class="muted">Lecture de « {{fileName}} »…</p>
  <form v-else-if="step==='form'" @submit.prevent="save" novalidate>
    <p class="row-between"><span>{{fileName}}<template v-if="queue.length"> · {{queue.length}} autre{{queue.length>1?'s':''}} en attente</template></span><a class="text-button" :href="url" target="_blank" rel="noopener">Voir le PDF<Icon name="ArrowUpRight" :size="14"/></a></p>
    <p v-for="w in detected.warnings" :key="w" class="form-error">{{w}}</p>
    <p v-if="detected.duplicateInvoiceId" class="form-error">Le numéro {{detected.reference}} existe déjà dans vos factures. <RouterLink :to="'/invoices/'+detected.duplicateInvoiceId" @click="close">Ouvrir la facture</RouterLink></p>
    <p v-if="detected.missing.length" class="form-error">Non détecté, à compléter ou vérifier : {{detected.missing.map(k=>names[k]).join(', ')}}.</p>
    <div class="form-grid">
      <label>Numéro de facture{{missing('reference')?' (non détecté)':''}}<input v-model="form.reference" maxlength="60" required></label>
      <label>Client{{missing('client')?' (non détecté)':''}}<select v-model="form.clientId" required><option value="" disabled>Choisir…</option><option value="new">+ Créer un nouveau client</option><option v-for="c in clients" :key="c.id" :value="c.id">{{c.name}}</option></select></label>
    </div>
    <div v-if="form.clientId==='new'" class="form-grid"><label>Nom du client<input v-model="form.newClient.name" maxlength="200" required></label><label>Email du client{{form.newClient.email?'':' (absent du PDF)'}}<input v-model="form.newClient.email" type="email" required></label><label>Adresse<textarea v-model="form.newClient.address" rows="3" maxlength="1000"></textarea></label><label>SIRET<input v-model="form.newClient.siret"></label></div>
    <div class="form-grid"><label>Date d’émission{{missing('issuedDate')?' (non détectée)':''}}<input v-model="form.issuedDate" type="date" :max="today()" required></label><label>Échéance{{missing('dueDate')?' (non détectée)':''}}<input v-model="form.dueDate" type="date" required></label></div>
    <label>Objet<input v-model="form.title" maxlength="200" required></label>
    <div v-for="(item,n) in form.items" :key="n" class="document-row" style="flex-wrap:wrap;align-items:flex-end">
      <label style="flex:3 1 220px">Désignation<input v-model="item.name" maxlength="200" required></label><label style="flex:1 1 80px">Quantité<input v-model="item.qty" inputmode="decimal" required></label><label style="flex:1 1 100px">Prix HT (€){{missing('total')?' (non détecté)':''}}<input v-model="item.unit" inputmode="decimal" required></label><label style="flex:1 1 70px">TVA %<input v-model="item.vat" inputmode="decimal" required></label>
      <button v-if="form.items.length>1" type="button" class="icon-button" aria-label="Retirer la ligne" @click="form.items.splice(n,1)"><Icon name="Trash2"/></button>
    </div>
    <p class="row-between"><button type="button" class="text-button" @click="addLine"><Icon name="Plus" :size="14"/>Ajouter une ligne</button><strong class="mono">Total TTC : {{total===null?'—':money(total,true)}}</strong></p>
    <p v-if="mismatch" class="form-error">Le total lu sur le PDF est {{money(readTotal,true)}} : vérifiez les lignes.</p>
    <label class="check-label"><input v-model="form.paid" type="checkbox">Déjà payée</label>
    <div v-if="form.paid" class="form-grid"><label>Date du paiement<input v-model="form.paidDate" type="date" :max="today()" required></label><label>Moyen<select v-model="form.method"><option v-for="m in ['transfer','card','cash','other']" :key="m" :value="m">{{labels[m]}}</option></select></label><label>Montant encaissé (€)<input v-model="form.paidAmount" inputmode="decimal" :placeholder="total===null?'':euros(total)"></label></div>
    <p class="section-note">Le PDF déposé reste le document officiel de la facture. Une fois enregistrée, elle n’est plus modifiable.</p>
    <p v-if="error" class="form-error">{{error}}</p>
    <div class="form-actions"><button type="button" class="btn" :disabled="busy" @click="queue.length?next():close()">{{queue.length?'Passer ce fichier':'Annuler'}}</button><button class="btn primary" :disabled="busy"><Icon name="Check"/>{{busy?'Enregistrement…':'Enregistrer la facture'}}</button></div>
  </form>
  <template v-else><p>La facture {{saved.reference}} est enregistrée.</p><div class="form-actions"><button type="button" class="btn" @click="view">Ouvrir la facture</button><button type="button" class="btn" @click="queue.length?next():reset()">{{queue.length?`Fichier suivant (${queue.length})`:'Importer une autre facture'}}</button><button type="button" class="btn primary" @click="close">Terminer</button></div></template>
</Modal>
</template>
