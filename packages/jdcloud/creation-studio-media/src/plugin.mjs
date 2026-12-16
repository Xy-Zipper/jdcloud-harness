/** 造物片场媒体 Host 插件：Skill 工具与前端按钮共用已认证生成和入库实现。 */
import { Buffer } from 'node:buffer';
import { resolve } from 'node:path';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createHarnessMediaRuntime } from './runtime.mjs';
import { createBillingRecorder } from './billing-recorder.mjs';
import { registerModelPointsGuard, registerProjectPointsGuard } from './project-points.mjs';
import { IMAGE_SIZES } from './image-generation.mjs';
import { DEFAULT_IMAGE_MODEL, SEEDREAM_MODELS } from './seedream.mjs';
export const name = 'creation-studio-media';
const prefix = '/api/external/v1/creation-studio/media/';
const operations = ['config', 'images/general', 'images/generate', 'images/quote', 'images/tasks', 'images/refresh', 'images/list', 'video/general', 'video/general/refresh', 'video/general/list', 'video/tasks', 'video/refresh', 'video/list', 'video/remake-transcript', 'billing/list', 'billing/sync', 'white-background/tasks', 'white-background/refresh', 'white-background/list'];
/** 工具只能操作本轮真实用户消息绑定的项目，工具结果不能重绑定项目上下文。 */
function assertProjectTurn(exec, args, tenantId, paidImage = false) {
    const event = exec.agent?.session.snapshotEvents().findLast((event) => event.type === 'user/message' && event.data.source?.kind === 'user');
    const content = event?.data.content?.filter(part => part.type === 'text').map(part => part.text).join('\n') || '';
    const message = content.trim().startsWith('/') ? content.slice(content.indexOf('\n') + 1) : content;
    let context, request;
    try {
        ({ context, request } = JSON.parse(message));
    }
    catch {
        throw new Error('媒体工具需要造物片场当前项目的请求上下文，请在项目阶段中调用。');
    }
    if (context?.projectId !== args.projectId || context.spaceId !== args.spaceId || context.tenantId !== tenantId
        || (context.planId && context.planId !== args.planId)) {
        throw new Error('媒体工具参数不属于本轮项目、方案或空间。');
    }
    // 规划轮次可查询和报价，但不能绕过页面积分确认调用付费生图。
    if (paidImage && request?.generateImages === false)
        throw new Error('本轮只整理分镜和报价，请在页面确认积分后再生成图片。');
    if (args.prompt !== undefined && request?.model !== undefined) {
        if (!SEEDREAM_MODELS.includes(request.model) || (args.model !== undefined && args.model !== request.model))
            throw new Error('生图模型必须与用户本轮选择一致。');
        return request.model;
    }
}
/**
 * Register authenticated media routes and tools; dispose waits for pending receipts.
 * @param ctx - Host services including JDCloud authentication and credentials.
 * @param config - Fixed platform, task storage, and credential references.
 */
export function apply(ctx, config) {
    const origin = new URL(config.platformURL);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash
        || !/^[a-f0-9]{24}$/iu.test(config.tenantId)) {
        throw new Error('媒体插件平台地址或租户配置无效。');
    }
    registerProjectPointsGuard(ctx, config, ctx.jdcloudAuthController);
    const keys = async (ref) => (await ctx.credentials.resolve(credentialRef(ref)))?.value || '';
    const billing = createBillingRecorder(config, ctx.jdcloudAuthController, keys);
    registerModelPointsGuard(ctx, billing);
    const pending = new Set();
    const observe = (operation) => {
        const task = operation.catch(error => { ctx.logger.warn('影子计量待恢复：%s', error.message); }).finally(() => pending.delete(task));
        pending.add(task);
    };
    ctx.on('agent/pre-step', async ({ agent, turn }, next) => {
        const decision = await next();
        if (decision.kind !== 'reject') {
            const parent = agent.session.header.parentSession ? ctx.get('agents')?.get(agent.session.header.parentSession)?.session : undefined;
            await billing.bind(agent.session, decision.messages, parent, turn);
        }
        return decision;
    });
    ctx.on('session/event', (session, event) => observe(billing.capture(session, event)));
    ctx.on('agent/turn-stopping', async ({ agent }) => {
        // 重读本次已落盘事件，恢复因进程内通知失败而未完成的计量；固定事件键去重。
        try {
            for (const event of agent.session.snapshotEvents()) await billing.capture(agent.session, event);
            // 补同步由插件持有到完成，不延迟本轮回复，也不重新发起模型请求。
            observe(billing.recover(agent.session));
        } catch (error) { ctx.logger.warn('影子计量待恢复：%s', error.message); }
    });
    ctx.effect(() => async () => { await Promise.allSettled([...pending]); await billing.close(); }, 'creation-studio-media:billing');
    const runtime = createHarnessMediaRuntime({ ...config, stateDirectory: resolve(config.stateDirectory) }, ctx.jdcloudAuthController, keys, async (bytes, mediaType) => {
        // 复用 Harness 的真实图片解码与尺寸核验，入库仍上传原始生成字节。
        const image = await ctx.attachments.saveImage({ data: bytes, mediaType });
        const dimensions = image.originalDimensions ?? image;
        return { width: dimensions.width, height: dimensions.height };
    }, fetch, billing);
    ctx.effect(() => () => runtime.close(), 'creation-studio-media:pending-operations');
    for (const operation of operations) {
        ctx.effect(() => ctx.webServer.register({
            kind: 'exact',
            path: `${prefix}${operation}`,
            auth: 'anonymous',
            async handler(req, res) {
                const send = (status, data) => {
                    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
                    res.end(JSON.stringify(data));
                };
                try {
                    if (req.method !== 'POST')
                        return send(405, { code: 405, message: '请使用 POST。' });
                    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/iu, '');
                    const tenant = req.headers['x-tenant-id'];
                    const base = req.headers['x-jdcloud-base-url'];
                    if (!token || tenant !== config.tenantId || base?.replace(/\/$/u, '') !== config.platformURL.replace(/\/$/u, ''))
                        return send(401, { code: 401, message: '媒体请求的登录、服务地址或租户不匹配。' });
                    const chunks = [];
                    let size = 0;
                    for await (const chunk of req) {
                        size += chunk.length;
                        if (size > 128 * 1024)
                            return send(413, { code: 413, message: '媒体请求过大。' });
                        chunks.push(chunk);
                    }
                    const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                    const data = await ctx.jdcloudAuthController.runExternalRequest(token, tenant, config.platformURL, AbortSignal.timeout(420_000), () => runtime.run(operation, input));
                    send(200, { code: 200, data });
                }
                catch (error) {
                    const failure = error;
                    send(failure.status || 400, { code: failure.status || 400, ...(failure.code ? { errorCode: failure.code } : {}),
                        ...(['images/general', 'video/general', 'video/general/refresh'].includes(operation) && failure.requestId ? { requestId: failure.requestId } : {}),
                        ...(['video/general', 'video/tasks'].includes(operation) && failure.submissionState === 'not-submitted' ? { submissionState: 'not-submitted' } : {}),
                        message: failure.message || '媒体任务执行失败。' });
                }
            },
        }), `creation-studio-media:${operation}`);
    }
    const scope = {
        projectId: { type: 'string', required: true, description: '当前项目的完整记录 ID。' },
        planId: { type: 'string', required: true, description: '当前采纳方案的完整记录 ID。' },
        spaceId: { type: 'string', required: true, description: '当前项目团队空间的完整记录 ID。' },
    };
    const register = (toolName, description, parameters, execute) => ctx.effect(() => ctx.tools.register(defineTool({
        name: toolName,
        description,
        parameters,
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        execute,
        presentCall: () => ({ card: 'generic', title: description, kind: 'other' }),
    })), toolName);
    register('creation_studio_image_generate', '为当前分镜或资产生成图片并上传项目素材；默认自有，仍须用户确认画面。', { ...scope, model: { type: 'string', enum: SEEDREAM_MODELS, description: '用户选择的即梦模型；未指定时使用 Seedream 5.0 pro。' }, requestId: { type: 'string', required: true, description: '稳定请求编号；重试必须沿用，不重新付费。' }, prompt: { type: 'string', required: true, description: '图片描述，说明各参考图片的职责。' }, size: { type: 'string', required: true, enum: IMAGE_SIZES }, referenceIds: { type: 'array', required: true, items: { type: 'string' }, description: '最多10张当前项目真实图片引用 ID，按图1、图2顺序。' } }, (args, exec) => {
        const model = assertProjectTurn(exec, args, config.tenantId, true);
        return runtime.run('images/generate', { ...args, model: model || args.model || DEFAULT_IMAGE_MODEL });
    });
    register('creation_studio_image_task', '报价、提交、查询或列出即梦 Seedream 5.0 图片任务；账号满载时排队并沿用原编号查询，生成前报价，完成后返回实际积分，仍须人工确认。',
        { ...scope, action: { type: 'string', required: true, enum: ['submit', 'refresh', 'list', 'quote'] },
            requestId: { type: 'string', description: '提交和查询必填，先写入分镜图片项的稳定 requestId；重试必须沿用。' },
            prompt: { type: 'string', description: '提交必填，说明参考图片的职责和需要保持的产品外观。' },
            model: { type: 'string', enum: SEEDREAM_MODELS, description: '用户选择的即梦模型；未指定时使用 Seedream 5.0 pro。' },
            size: { type: 'string', enum: IMAGE_SIZES },
            referenceIds: { type: 'array', items: { type: 'string' }, description: '提交必填，当前项目真实图片引用 ID，按顺序对应参考图；没有参考时传空数组。' } },
        async ({ action, ...args }, exec) => {
            const model = assertProjectTurn(exec, args, config.tenantId, action === 'submit');
            const result = await runtime.run(action === 'quote' ? 'images/quote' : action === 'submit' ? 'images/tasks' : action === 'refresh' ? 'images/refresh' : 'images/list',
                ['submit', 'quote'].includes(action) ? { ...args, model: model || args.model || DEFAULT_IMAGE_MODEL } : args);
            return action === 'list' ? { tasks: result } : result;
        });
    register('creation_studio_video_task', '按已保存批次选择的 Seedance 2.0、2.0-fast、2.0-mini 或2.5模型提交参考生视频，或查询、列出任务；完成后上传项目素材。', { ...scope, action: { type: 'string', required: true, enum: ['submit', 'refresh', 'list'] }, requestId: { type: 'string', description: '提交及查询使用的稳定请求编号。' }, batchId: { type: 'string', description: '提交时必填，当前方案已保存的视频批次 ID。' } }, async ({ action, ...args }, exec) => {
        assertProjectTurn(exec, args, config.tenantId);
        const result = await runtime.run(action === 'submit' ? 'video/tasks' : action === 'refresh' ? 'video/refresh' : 'video/list', args);
        return action === 'list' ? { tasks: result } : result;
    });
    return { settle: billing.remake, checkRemake: billing.checkRemake };
}
