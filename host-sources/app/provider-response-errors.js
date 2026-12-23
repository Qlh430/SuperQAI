"use strict";

const { normalizeImageResultData } = require("./media-image-contract");

function isBalanceExhaustedMessage(rawText, httpStatus = 0) {
  if (Number(httpStatus) === 402) return true;
  const text = String(rawText || "").toLowerCase().replace(/[_-]+/g, " ");
  // Strip refund/reimbursement sentences before checking balance keywords so
  // messages like "Any deducted quota has been refunded automatically" never misclassify.
  const withoutRefund = text
    .replace(/[^.!?\n。！？]*\b(?:refund|refunded|returned|restored)\b[^.!?\n。！？]*/gi, " ")
    .replace(/[^。！？\n]*(?:已退还|已退款|已返还|自动退回)[^。！？\n]*/g, " ");
  return /\binsufficient\s+(?:user\s+)?(?:balance|quota|credits?|funds)\b/.test(withoutRefund)
    || /\b(?:balance|quota|credits?|funds)\b.{0,40}\b(?:insufficient|exhausted|depleted|exceeded|not enough|too low)\b/.test(withoutRefund)
    || /\b(?:exceeded|exhausted|out of|no)\b.{0,25}\b(?:quota|credits?|balance)\b/.test(withoutRefund)
    || /\bbilling\s+hard\s+limit\s+reached\b/.test(withoutRefund)
    || /(?:余额|额度|配额|积分|点数).{0,12}(?:不足|耗尽|用尽|超限|已用完)|(?:超出|超过).{0,12}(?:额度|配额)|欠费/.test(withoutRefund);
}

// Only call this for a received upstream response, never for a transport error.
function isQuotaRejection(status, detail) {
  const httpStatus = Number(status);
  if (!(httpStatus >= 200 && httpStatus < 300) && !(httpStatus >= 400 && httpStatus < 500)) return false;
  let payload = detail;
  if (typeof payload === "string") {
    try { payload = JSON.parse(payload); } catch { payload = null; }
  }
  if (payload && typeof payload === "object") {
    // A task ID/output is evidence of acceptance, even with contradictory errors.
    if (payload.task_id || payload.taskId || payload.id
      || payload.data?.task_id || payload.data?.taskId || payload.data?.id
      || (Array.isArray(payload.data) && payload.data.some(item => item?.task_id || item?.taskId || item?.id))
      || payload.choices?.length || payload.candidates?.length || payload.output?.length
      || normalizeImageResultData(payload).length) return false;
  }
  const error = payload?.error || payload?.data?.error;
  const code = error?.code || error?.type || payload?.code || payload?.statusCode || payload?.data?.code;
  const serviceFailure = code && !["0", "200", "ok", "success"].includes(String(code).toLowerCase());
  if (httpStatus < 400 && !error && payload?.success !== false && !serviceFailure) return false;
  if (httpStatus === 402) return true;
  const message = payload && typeof payload === "object"
    ? [code, typeof error === "string" ? error : error?.message,
      payload.message, payload.msg, payload.data?.message].filter(Boolean).join(" ")
    : String(detail || "");
  return isBalanceExhaustedMessage(message, httpStatus);
}

module.exports = { isQuotaRejection, isBalanceExhaustedMessage };
