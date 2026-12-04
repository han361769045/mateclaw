import { createHash } from 'node:crypto';
import { lstat, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { notifyPersonalLoginByEmail } from './mail-notify.mjs';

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
  const mode = args[0];
  const modes = ['mcp', 'personal-mcp', 'personal-mcp-http', 'sales-gateway', 'single-container',
    'verify-direct-api', 'import-api-authorization', 'personal-api-mcp-http'];
  if (args.length > 1 || (args.length && !modes.includes(mode))) {
    throw new Error(`用法：node cli.mjs [${modes.join('|')}]`);
  }
  if (mode === 'verify-direct-api') {
    if (stdin.isTTY) throw new Error('请通过标准输入提供用于 API 的已授权访问令牌。');
    let input = '';
    stdin.setEncoding('utf8');
    for await (const chunk of stdin) {
      input += chunk;
      if (input.length > 16386) throw new Error('API 授权输入超出长度限制。');
    }
    const { verifyDirectInquiryApi } = await import('./api-list.mjs');
    const summary = await verifyDirectInquiryApi({ accessToken: input.trim(),
      tokenHeader: process.env.GSCM_API_TOKEN_HEADER,
      tokenPrefix: process.env.GSCM_API_TOKEN_PREFIX });
    console.log(JSON.stringify(summary));
    if (summary.status !== 'OK') process.exitCode = 1;
    return;
  }
  if (mode === 'single-container') {
    const { serveSingleContainer } = await import('./process-pool.mjs');
    await serveSingleContainer();
    return;
  }
  if (mode === 'sales-gateway') {
    const { startSalesGateway } = await import('./sales-gateway.mjs');
    const gateway = await startSalesGateway();
    const stop = () => { void gateway.close().catch(() => { process.exitCode = 1; }); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    return;
  }
  if (mode === 'import-api-authorization' || mode === 'personal-api-mcp-http') {
    const { createApiAuthorization } = await import('./api-authorization.mjs');
    const { directInquiryRequest } = await import('./api-list.mjs');
    const api = directInquiryRequest({ tokenHeader: process.env.GSCM_API_TOKEN_HEADER,
      tokenPrefix: process.env.GSCM_API_TOKEN_PREFIX });
    const owner = process.env.GSCM_PERSONAL_OWNER?.trim();
    const keyFile = process.env.GSCM_API_KEY_FILE;
    if (!keyFile) throw new Error('缺少 GSCM_API_KEY_FILE。');
    const keyInfo = await lstat(keyFile);
    if (!keyInfo.isFile() || keyInfo.size > 66 || keyInfo.mode & 0o077) throw new Error('API 密钥文件权限或格式无效。');
    const keyText = (await readFile(keyFile, 'utf8')).trim();
    if (!/^[a-f0-9]{64}$/i.test(keyText)) throw new Error('API 密钥文件格式无效。');
    const authorization = createApiAuthorization({ owner, api, key: Buffer.from(keyText, 'hex'),
      directory: process.env.GSCM_API_AUTH_DIR, tokenUrl: process.env.GSCM_API_OAUTH_TOKEN_URL,
      clientId: process.env.GSCM_API_OAUTH_CLIENT_ID, clientSecret: process.env.GSCM_API_OAUTH_CLIENT_SECRET,
      authorizationUrl: process.env.GSCM_API_OAUTH_AUTHORIZATION_URL, redirectUri: process.env.GSCM_API_OAUTH_REDIRECT_URI,
      scope: process.env.GSCM_API_OAUTH_SCOPE,
      expectedIdentity: { tenantId: process.env.GSCM_PERSONAL_TENANT_ID, id: process.env.GSCM_PERSONAL_ACCOUNT_ID,
        proof: process.env.GSCM_PERSONAL_IDENTITY_PROOF } });
    if (mode === 'import-api-authorization') {
      if (stdin.isTTY) throw new Error('请从受控授权来源通过标准输入导入令牌。');
      let input = '';
      stdin.setEncoding('utf8');
      for await (const chunk of stdin) {
        input += chunk;
        if (input.length > 65536) throw new Error('API 授权输入超出长度限制。');
      }
      let payload;
      try { payload = JSON.parse(input); }
      catch { throw new Error('API 授权输入格式无效。'); }
      const result = await authorization.importTokens(payload);
      console.log(JSON.stringify(result));
      if (result.status !== 'OK') process.exitCode = 1;
      return;
    }
    const { createApiPortal } = await import('./api-portal.mjs');
    const { servePersonalHttp } = await import('./mcp-http.mjs');
    let mapping;
    try { if (process.env.GSCM_API_QUERY_MAPPING) mapping = JSON.parse(process.env.GSCM_API_QUERY_MAPPING); }
    catch { throw new Error('GSCM API 查询映射格式无效。'); }
    const portal = createApiPortal({ authorization, api, mapping });
    const server = await servePersonalHttp(portal, { personalOwner: owner, directApi: true, loginCallback: authorization.callback });
    const stop = () => { void server.close().catch(() => { process.exitCode = 1; }); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    return;
  }
  const { profileDirectory, SharedPortal } = await import('./portal.mjs');
  if (mode === 'personal-mcp' || mode === 'personal-mcp-http') {
    const owner = process.env.GSCM_PERSONAL_OWNER?.trim();
    if (!owner) throw new Error('缺少配置 GSCM_PERSONAL_OWNER');
    const expectedIdentity = {
      account: process.env.GSCM_PERSONAL_ACCOUNT?.trim() || undefined,
      tenantId: process.env.GSCM_PERSONAL_TENANT_ID?.trim(),
      id: process.env.GSCM_PERSONAL_ACCOUNT_ID?.trim(),
      proof: process.env.GSCM_PERSONAL_IDENTITY_PROOF?.trim(),
    };
    const ownerDirectory = 'personal-' + createHash('sha256').update(owner).digest('hex');
    const profile = join(dirname(profileDirectory()), ownerDirectory, 'portal-profile');
    const fresh = mode === 'personal-mcp-http' && process.env.GSCM_FRESH_LOGIN === 'true';
    // The supervisor reserves the dormant slot before launching this worker.
    if (fresh) await rm(profile, { recursive: true, force: true });
    const portal = new SharedPortal({
      recoverChromeLocks: mode === 'personal-mcp-http' && process.env.GSCM_RECOVER_CHROME_LOCKS === 'true',
      profile,
      expectedIdentity,
      enrollment: fresh && process.env.GSCM_ENROLL_PORTAL_ACCOUNT === 'true',
      loginTenant: fresh && process.env.GSCM_CHOOSE_LOGIN_TENANT === 'true' ? null : fresh && process.env.GSCM_LOGIN_TENANT_ID ? {
        id: process.env.GSCM_LOGIN_TENANT_ID, ...process.env.GSCM_LOGIN_TENANT_NAME && { name: process.env.GSCM_LOGIN_TENANT_NAME },
      } : undefined,
      maintenance: { notify: notifyPersonalLoginByEmail },
    });
    if (mode === 'personal-mcp-http') {
      const { servePersonalHttp } = await import('./mcp-http.mjs');
      const desktop = process.env.GSCM_DESKTOP_ENABLED === 'true'
        ? (await import('./desktop.mjs')).workerDesktop() : undefined;
      const http = await servePersonalHttp(portal, { personalOwner: owner, desktop, authorizeBrowser: fresh });
      const stop = async () => {
        try { await http.close(); }
        catch { process.exitCode = 1; }
      };
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
    } else {
      const { serve } = await import('./mcp.mjs');
      await serve(portal, undefined, { personalOwner: owner });
    }
    portal.startMaintenance();
    return;
  }
  const portal = new SharedPortal();
  if (mode === 'mcp') {
    const { serve } = await import('./mcp.mjs');
    await serve(portal);
    portal.startMaintenance();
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
    await portal.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
