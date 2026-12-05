/**
 * adapter-tools-retry.mjs — 适配器工具面补扫循环（2026-11-28）
 *
 * 背景：gateway 启动时对每个消费端只拉一次动作清单，失败（典型：bridge 尚未
 * 启动，manifest ECONNREFUSED）即永久跳过——启动顺序竞态导致 wx 发送工具
 * 整体缺失（实测事故）。本模块在主装配后对「未成功」的消费端做后台重扫：
 *
 * - 每轮重新取 consumers()（消费端动态出现，如 bridge 稍后连上）
 * - 仅对尚未成功的 id 重拉 manifest；拉到即回调 assemble（增量 executor
 *   装配，chat_<platform>_* 命名空间隔离无冲突，/v1/tools 实时汇总生效）
 * - 全部成功后自动停止；失败日志按 throttleEvery 轮节流，防刷屏
 * - 兜底（2026-12-05 死锁修复）：assemble 因「executor already registered」
 *   失败 = 主装配已就绪，视为成功退出；达到 maxRounds 强制停止，不再无限扫
 * - 单轮未结束不重入（in-flight 防并发），避免 interval 触发重复拉取/装配
 *
 * 依赖注入（consumers/fetchManifest/assemble 均由调用方传入），纯逻辑可单测。
 */

/**
 * @param {object} opts
 * @param {() => Array<{id: string, callbackBase?: string}>} opts.consumers
 *     动态取已注册消费端列表（每轮现取，捕捉稍后连上的 bridge）。
 * @param {({adapter: object, timeoutMs: number, logger: Function}) => Promise<object>} opts.fetchManifest
 * @param {(adapter: object, manifest: object) => void|Promise<void>} opts.assemble
 *     装配回调：为该适配器创建增量 executor 并 registry.add。
 * @param {string[]} [opts.initialPending] 启动装配失败的 adapter id 列表（空数组 = 不启动扫描）。
 * @param {number} [opts.timeoutMs] 单次拉取超时（透传 fetchAdapterManifest）。
 * @param {number} [opts.intervalMs] 扫描间隔（默认 30s）。
 * @param {number} [opts.throttleEvery] 失败日志节流：每 N 轮输出一次（默认 5，首轮必出）。
 * @param {number} [opts.maxRounds] 最大重扫轮数，超限强制停止（默认 60 = 30 分钟）。
 * @param {Function} [opts.logger]
 * @returns {{ stop(): void, pendingCount(): number }}
 */
export function createAdapterManifestRetry({
  consumers,
  fetchManifest,
  assemble,
  initialPending = [],
  timeoutMs = 10_000,
  intervalMs = 30_000,
  throttleEvery = 5,
  maxRounds = 60,
  logger = () => {},
} = {}) {
  if (typeof consumers !== 'function') throw new TypeError('consumers must be a function');
  if (typeof fetchManifest !== 'function') throw new TypeError('fetchManifest must be a function');
  if (typeof assemble !== 'function') throw new TypeError('assemble must be a function');
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new TypeError('intervalMs must be positive');
  if (!Number.isFinite(maxRounds) || maxRounds <= 0) throw new TypeError('maxRounds must be positive');
  if (!Array.isArray(initialPending)) throw new TypeError('initialPending must be an array');

  /** 未成功消费端 id 集合（Set 语义：幂等去重） */
  const pending = new Set(initialPending);
  let timer = null;
  let round = 0;
  let stopped = false;
  let scanning = false;

  function stop() {
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function scanOnce() {
    if (scanning || stopped) return; // in-flight 防并发：上轮未结束跳过本轮
    scanning = true;
    try {
      round += 1;
      // 每轮现取消费端：稍后连上的 bridge 才会出现在列表里
      const registered = new Map(
        (consumers() ?? [])
          .filter((entry) => entry?.callbackBase)
          .map((entry) => [entry.id, entry]),
      );
      const targets = [...pending].filter((id) => registered.has(id));
      if (targets.length === 0) return;

      for (const id of targets) {
        const adapter = registered.get(id);
        try {
          const manifest = await fetchManifest({ adapter, timeoutMs, logger });
          await assemble(adapter, manifest);
          pending.delete(id);
          logger(`adapter tools retry: "${id}" assembled `
            + `${Array.isArray(manifest?.actions) ? manifest.actions.length : '?'} actions`
            + `${pending.size > 0 ? `（待补扫 ${pending.size} 个）` : '（全部就绪，停止扫描）'}`);
        } catch (error) {
          const msg = String(error?.message ?? error);
          // 「executor already registered」= 主装配已把该适配器装好（同名冲突），
          // 语义上是就绪而非失败——视为成功退出。否则 pending 永不清空，
          // 循环永不退出（2026-12-05 死锁：第 26 轮仍循环的实测根源）。
          if (/already registered/.test(msg)) {
            pending.delete(id);
            logger(`adapter tools retry: "${id}" 已就绪（executor 已注册，视为装配成功）`
              + `${pending.size > 0 ? `（待补扫 ${pending.size} 个）` : '（全部就绪，停止扫描）'}`);
            continue;
          }
          // 节流：首轮必出，之后每 throttleEvery 轮一条
          if (round === 1 || round % throttleEvery === 1) {
            logger(`adapter tools retry: "${id}" 仍未就绪（第 ${round} 轮，每 ${Math.round(intervalMs / 1000)}s 重扫）: ${msg}`);
          }
        }
      }
      if (pending.size === 0) {
        stop();
      } else if (round >= maxRounds) {
        logger(`adapter tools retry: 达到最大轮数 ${maxRounds}，停止补扫（仍未就绪: ${[...pending].join(', ')}）——`
          + '适配器长期不可达，请检查服务状态后重启网关重试');
        stop();
      }
    } finally {
      scanning = false;
    }
  }

  return {
    start() {
      if (stopped) return;
      if (pending.size === 0) {
        logger('adapter tools retry: 无待补扫适配器，不启动扫描');
        return;
      }
      logger(`adapter tools retry: 启动补扫（待 ${[...pending].join(', ')}，每 ${Math.round(intervalMs / 1000)}s）`);
      // 立即跑首轮，之后按间隔重扫
      scanOnce();
      if (!stopped && pending.size > 0) {
        timer = setInterval(() => { scanOnce(); }, intervalMs);
        timer.unref?.();
      }
    },
    stop,
    pendingCount() {
      return pending.size;
    },
  };
}
