import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { SharedPortal } from './portal.mjs';
import { configureWorkflow } from './workflow.mjs';

async function showInquiryDetail(portal, inquiryNumber) {
  if (!inquiryNumber) { console.log('用法：d <询价单号>'); return; }
  const result = await portal.inquiryDetail(inquiryNumber);
  if (result.status !== 'OK') {
    const hints = {
      INVALID_INQUIRY: '请检查询价单号。',
      NOT_ON_PAGE: '请先在厂商报价列表筛选或翻到包含该单号的页面。',
      NEED_NAVIGATION: '请打开厂商报价列表，或打开该单号的询价明细。',
      BUSY: '请先完成当前窗口的操作。',
      PAGE_CHANGED: '未能核对询价单号或明细格式。',
      NO_DETAIL_RESPONSE: '本次查询未取得可核对的询价明细响应。',
      LOGIN_REQUIRED: '请在工作站完成门户验证。',
    };
    console.log(result.message || hints[result.status] || result.status);
    return;
  }
  console.log(`${result.inquiry.inquiryNumber} · ${result.inquiry.customer} · ${result.materials.length} 行物料`);
  console.table(result.materials.map(item => ({
    行号: item.line, 料号: item.code, 品名: item.name, 规格: item.spec,
    数量: item.quantity, 单位: item.unit,
  })));
  for (const file of result.files) console.log(`客户附件 · ${file.line ? '物料行 ' + file.line : '整单'} · ${file.path}`);
  for (const file of result.failures) console.log(`下载失败 · ${file.name || '未提供文件名'} · ${file.reason}`);
  for (const warning of result.attachmentWarnings) console.log(`附件引用缺少文件信息 · ${warning.line ? '物料行 ' + warning.line : '整单'}`);
  if (!result.files.length && !result.failures.length && !result.attachmentWarnings.length) console.log('此询价单未列出客户附件。');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && !['mcp', 'workflow'].includes(args[0]))) {
    throw new Error('用法：node cli.mjs [mcp|workflow]');
  }
  const portal = new SharedPortal();
  const workflow = configureWorkflow(portal);
  if (args[0] === 'mcp') {
    const { serve } = await import('./mcp.mjs');
    await serve(portal, () => workflow?.stop());
    portal.startMaintenance();
    workflow?.start();
    return;
  }
  if (args[0] === 'workflow') {
    if (!workflow) throw new Error('独立工作流模式需要设置 GSCM_WORKFLOW_BASE_URL 和 GSCM_WORKFLOW_INGEST_KEY。');
    const closed = new Promise(resolve => {
      process.once('SIGTERM', resolve);
      process.once('SIGINT', resolve);
    });
    workflow.start({keepAlive:true});
    portal.startMaintenance();
    console.error('GSCM 新单监测已启动。请在专用工作站桌面完成门户验证。');
    await closed;
    await workflow.stop();
    await portal.close();
    return;
  }
  if (!stdin.isTTY) throw new Error('请在适配器工作站的交互式终端运行 pnpm start');
  const terminal = createInterface({ input: stdin, output: stdout });
  const controller = new AbortController();
  terminal.on('SIGINT', () => controller.abort());
  terminal.on('close', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  try {
    console.log((await portal.openLogin()).message);
    portal.startMaintenance();
    workflow?.start();
    while (!controller.signal.aborted) {
      const input = (await terminal.question('q 查询询价单 · d <单号> 明细及客户附件 · r 显示登录窗口 · x 退出 > ',
        { signal: controller.signal })).trim();
      const action = input.toLowerCase();
      const detail = /^d(?:\s+(.*))?$/iu.exec(input);
      if (detail) await showInquiryDetail(portal, detail[1]);
      if (action === 'x') break;
      if (action === 'r') console.log((await portal.openLogin()).message);
      if (action === 'q') {
        const data = await portal.listInquiries();
        console.log(data.message || data.status);
        if (data.status === 'OK') console.table(data.rows);
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    terminal.close();
    await workflow?.stop();
    await portal.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
