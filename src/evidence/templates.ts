/**
 * 4 类脱敏模板 · 统一入口（向后兼容层）
 *
 * 历史说明：
 *   - 旧版 templates.ts 把 4 类模板生成逻辑集中在单一文件 `generateTemplate(type, targetBytes)`
 *   - T26 起，4 类模板拆分为独立模块（review-list / rectify-ledger / self-check / adverse-event），
 *     每个文件独立导出 generate({ targetBytes, templateType, ... })
 *   - 本文件保留 `templates` / `generateTemplate` 旧 API 供既有测试 / 调用方使用（manifest.spec.ts 等）
 *
 * 命名映射（与 templates/ 子目录一一对应）：
 *   - 'list'        → review-list.ts        (评审清单)
 *   - 'rectify'     → rectify-ledger.ts     (整改台账)
 *   - 'selfCheck'   → self-check.ts         (自查报告)
 *   - 'adverseEvent'→ adverse-event.ts      (不良事件台账)
 */

import type { EvidenceTemplate } from './manifest.js';

import * as reviewList from './templates/review-list.js';
import * as rectifyLedger from './templates/rectify-ledger.js';
import * as selfCheck from './templates/self-check.js';
import * as adverseEvent from './templates/adverse-event.js';

const LABELS: Record<EvidenceTemplate, string> = {
  list: '评审清单',
  rectify: '整改台账',
  selfCheck: '自查报告',
  adverseEvent: '不良事件台账',
};

/** 新 API：按模板类型分发到对应模块的 generate(opts) */
export function generateTemplate(type: EvidenceTemplate, targetBytes: number): Uint8Array {
  if (!Number.isInteger(targetBytes) || targetBytes < 64) {
    throw new Error('targetBytes must be an integer >= 64');
  }
  switch (type) {
    case 'list':
      return reviewList.generate({ targetBytes, templateType: 'list' });
    case 'rectify':
      return rectifyLedger.generate({ targetBytes, templateType: 'rectify' });
    case 'selfCheck':
      return selfCheck.generate({ targetBytes, templateType: 'selfCheck' });
    case 'adverseEvent':
      return adverseEvent.generate({ targetBytes, templateType: 'adverseEvent' });
    default: {
      const exhaustive: never = type;
      throw new Error(`unknown template type: ${String(exhaustive)}`);
    }
  }
}

/** 旧 API：templates 对象（按 camelCase key 取各模板的便捷构造器） */
export const templates: Record<EvidenceTemplate, (bytes?: number) => Uint8Array> = {
  list: (bytes = 1024) => reviewList.generate({ targetBytes: bytes, templateType: 'list' }),
  rectify: (bytes = 1024) => rectifyLedger.generate({ targetBytes: bytes, templateType: 'rectify' }),
  selfCheck: (bytes = 1024) => selfCheck.generate({ targetBytes: bytes, templateType: 'selfCheck' }),
  adverseEvent: (bytes = 1024) => adverseEvent.generate({ targetBytes: bytes, templateType: 'adverseEvent' }),
};

// 导出 4 个新模块，供 T27 / T28 / T30 等任务直接使用
export { reviewList, rectifyLedger, selfCheck, adverseEvent };
export type { ReviewListRow } from './templates/review-list.js';
export type { RectifyLedgerRow } from './templates/rectify-ledger.js';
export type { SelfCheckRow } from './templates/self-check.js';
export type { AdverseEventRow } from './templates/adverse-event.js';

// 保留 LABELS / 默认导出便于既有 caller
export { LABELS as TEMPLATE_LABELS };
export default { generateTemplate, templates, LABELS };