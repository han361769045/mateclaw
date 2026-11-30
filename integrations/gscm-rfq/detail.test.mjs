import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { parseInquiryDetail, readInquiryDetail } from './detail.mjs';

const portal = 'http://portal.invalid';
const api = 'http://api.invalid';
const number = 'TEST-RFQ-12';
const id = 'internal-12';
const customer = '测试客户';
const customerFile = { name: '设备规格.pdf', fileUrl: 'https://files.invalid/customer-spec' };
const vendorFile = { name: '供应商历史成本.pdf', fileUrl: 'https://files.invalid/vendor' };
function details() {
  return { code:200, success:true, data:{
    sourceBillNo:number, billNo:id, companyName:customer, quoteCurrency:'CNY', priceContainTaxFlag:0,
    inquiryFileList:[customerFile], quoteCommitmentLetterList:[], unrelatedVendorFiles:[vendorFile],
    productList:[{ price:42, qty:'99',
      billNo:id, item:10, productCode:'000042', productName:'设备', productScale:'A型',
      inquiryQty:'3.500', unitName:'台', otherContent:JSON.stringify([{item_list:[
        {key:'warranty',description:'保固期(月)',data_type:'int',required:1,value:''},
        {key:'comment',description:'备注',data_type:'string',required:0,value:''}
      ]}]), fileList:[{...customerFile,name:'物料规格.pdf'}]
    }]
  }};
}

test('selects exact customer inquiry, preserves its item codes, quantities and only customer attachments', () => {
  const raw = details();
  const output = parseInquiryDetail(raw,number,id,customer);
  assert.equal(output.status,'OK');
  assert.equal(output.inquiry.customer,customer);
  assert.equal(output.inquiry.taxIncluded,'未税');
  assert.deepEqual(output.materials[0].requiredFields,[{key:'warranty',label:'保固期(月)',type:'int'}]);
  assert.equal(output.materials.length,1);
  assert.deepEqual([output.materials[0].line,output.materials[0].code,output.materials[0].quantity],['10','000042','3.500']);
  assert.deepEqual(output.attachments.map(f=>[f.scope,f.line,f.name]),[
    ['inquiry',null,'设备规格.pdf'],['material','10','物料规格.pdf']]);
  assert.equal(JSON.stringify(output).includes('供应商历史成本'),false);
  for (const mismatch of [[number+'X',id,customer],[number,id+'X',customer],[number,id,'其他']]) {
    const failure=parseInquiryDetail(raw,...mismatch);assert.equal(failure.status,'PAGE_CHANGED');assert.equal(failure.materials.length,0);
  }
  raw.data.productList.push(raw.data.productList[0]);
  assert.equal(parseInquiryDetail(raw,number,id,customer).status,'PAGE_CHANGED');
});

test('unresolved material attachment references remain visible', () => {
  const raw=details();
  Object.assign(raw.data.productList[0],{files:'stored-reference',fileList:[]});
  assert.deepEqual(parseInquiryDetail(raw,number,id,customer).attachmentWarnings,[{scope:'material',line:'10'}]);
});

test('reads a fresh detail response issued by the tab when it opens the exact inquiry text link', async t => {
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({serviceWorkers:'block'});
  let writes=0;
  await page.route('**/*', async route=>{
    const url=new URL(route.request().url());
    if (url.origin===portal) {
      return route.fulfill({contentType:'text/html; charset=utf-8',body:`
        <div class="el-table"><div class="el-table__header-wrapper"><table><thead><tr><th>客戶</th><th>询价单号</th></tr></thead></table></div>
          <div class="el-table__body-wrapper"><table><tbody><tr><td>${customer}</td><td><span class="alink" id="open">${number}</span></td>
            <td><button onclick="fetch('/illegal',{method:'POST'})">开始报价</button></td></tr></tbody></table></div></div>
        <script>document.getElementById('open').onclick=()=>{
          location.hash='/sale/inquiry/detail?id=${id}&type=1';
          fetch('${api}/mmcloud-rfq/bid/info/inquiry/detail?inquiryBillNo=${id}').then(r=>r.json())
        };</script>`});
    }
    if (route.request().method()!=='GET') {writes++;return route.abort();}
    if (url.origin===api && url.pathname==='/mmcloud-rfq/bid/info/inquiry/detail') {
      return route.fulfill({headers:{'access-control-allow-origin':portal},json:details()});
    }
    return route.abort();
  });
  await page.goto(portal+'/origin/#/sale/inquiry/list');
  const options={portalOrigin:portal,apiOrigin:api,timeout:2000};
  assert.equal((await readInquiryDetail(page,number+'X',options)).status,'NOT_ON_PAGE');
  assert.equal((await readInquiryDetail(page,number,options)).status,'OK');
  assert.equal(writes,0);
  assert.equal(page.listenerCount('request'),0);
  assert.equal(page.listenerCount('response'),0);
});

test('reuses an open detail tab only when its two identifiers and customer match', async t => {
  const browser = await chromium.launch({ channel:'chrome', headless:true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  let customerValue = customer;
  let reads = 0;
  const field = (key, value) => `<div class="el-form-item"><label class="el-form-item__label">${key}：</label>
    <div class="el-form-item__content"><p class="form-disabled-item">${value}</p></div></div>`;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === portal) {
      return route.fulfill({ contentType:'text/html; charset=utf-8', body:`
        <h2 class="page-title">客户询价详情</h2><div class="detail-box">
        ${field('客戶',customerValue)}${field('询价编号',id)}${field('询价单号',number)}</div>
        <script>fetch('${api}/mmcloud-rfq/bid/info/inquiry/detail?inquiryBillNo=${id}')</script>` });
    }
    if (url.origin === api && url.pathname === '/mmcloud-rfq/bid/info/inquiry/detail') {
      reads++;
      return route.fulfill({ headers:{'access-control-allow-origin':portal}, json:details() });
    }
    return route.abort();
  });
  await page.goto(portal+'/origin/#/sale/inquiry/detail?id='+id);
  await page.waitForLoadState('networkidle');
  const options = { portalOrigin:portal, apiOrigin:api, timeout:2000 };
  assert.equal((await readInquiryDetail(page,number+'X',options)).status,'NEED_NAVIGATION');
  assert.equal(reads,1);
  const result = await readInquiryDetail(page,number,options);
  assert.equal(result.status,'OK');
  assert.equal(result.source,'portal-detail-api');
  assert.equal(reads,2);
  customerValue = '其他客户';
  await page.reload();
  await page.waitForLoadState('networkidle');
  assert.equal((await readInquiryDetail(page,number,options)).status,'PAGE_CHANGED');
});
