// ==========================================
// MONTHLY PROVIDENT FUND PAYROLL REPORT
// ==========================================
// Ports Report/generate_pf_report.py into Google Apps Script.
// Generates one native Google Spreadsheet per month (PF_UPDATE_YYMM)
// in PF_REPORT_FOLDER_ID with one tab per company (TAA, TAX, AVC).

const PF_COMPANY_MAP = {
  'TAA Thai AirAsia Co., Ltd': 'TAA',
  'TAX Thai AirAsia X Co Ltd': 'TAX',
  'AVC Asia Aviation Center Co., LTD': 'AVC'
};

const PF_OUTPUT_HEADERS = [
  'EMPNO',
  'PROVFUND_ID',
  'MEMBER_NO',
  'EFFECTIVE_FROM',
  'EFFECTIVE_TO',
  'MEMBER_DATE',
  'USE_EMPLOYEE_POLICY_RATE',
  'EMPLOYEE_RATE',
  'USE_EMPLOYER_POLICY_RATE',
  'EMPLOYER_RATE',
  'REASON_TYPE',
  'INVESTMENT_PLAN',
  'STATUS',
  'remark',
  'Company',
  'Work Email'
];

const PF_REMARK_SORT_ORDER = {
  '1st Withdrawal': 1,
  '2nd Withdrawal': 2,
  '3rd Withdrawal': 3,
  'Change %': 4,
  '1st New Application': 5,
  '2nd New Application': 6,
  '3rd New Application': 7
};

const PF_ORDINAL = { 1: '1st', 2: '2nd', 3: '3rd' };
const PF_REASON_BY_MEMBERSHIP = {
  1: 'NEWMEMBER',
  2: 'REHIRENEWMEMBER',
  3: '3RDMEMBER'
};

// ==========================================
// PUBLIC ENTRY POINTS
// ==========================================

/**
 * Runs the monthly Provident Fund report for the given YYMM period
 * (or auto-detects the current/just-closed payroll period in Asia/Bangkok).
 * Creates PF_UPDATE_<YYMM> in PF_REPORT_FOLDER_ID and sends a Gmail summary.
 *
 * @param {string} [periodStr] Optional YYMM string, e.g. '2612'.
 * @return {Object} Summary object with spreadsheetUrl, totalRows, companyCounts, warnings, notices.
 */
function runMonthlyPFReport(periodStr) {
  const period = periodStr ? String(periodStr).trim() : getDefaultPFPeriod_();
  const { year, month } = parsePFPeriod_(period);
  const { winStart, winEnd } = getPFCutoffWindow_(year, month);

  const firstOfMonth = makeBkkDate_(year, month, 1, 0, 0, 0);
  const lastDay = new Date(year, month, 0).getDate();
  const lastOfMonth = makeBkkDate_(year, month, lastDay, 0, 0, 0);

  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  const rawLogs = loadPFSheetRows_(ss.getSheetByName(SHEET_AUDIT));
  const rawEnrolls = loadPFSheetRows_(ss.getSheetByName(SHEET_ENROLLMENTS));
  const rawUsers = loadPFSheetRows_(ss.getSheetByName(SHEET_USERS));

  const usersById = {};
  rawUsers.forEach(u => {
    const eid = normalizePFEmpId_(u.Allstars_ID);
    if (eid !== null) usersById[eid] = u;
  });

  const enrollsById = {};
  rawEnrolls.forEach(e => {
    const eid = normalizePFEmpId_(e.Allstars_ID);
    if (eid !== null) enrollsById[eid] = e;
  });

  // 1. Parse Audit_Log rows & identify CANCELLED transactions
  const cancelledTxIds = {};
  const parsedLogs = rawLogs.map((row, idx) => {
    const txId = String(row.Transaction_ID || '').trim();
    const evtType = String(row.Event_Type || '').trim();
    const action = String(row.Action || '').trim();
    const empId = normalizePFEmpId_(row.Allstars_ID);

    let ed = {};
    if (row.Event_Data) {
      try {
        ed = JSON.parse(row.Event_Data);
      } catch (err) {
        ed = {};
      }
    }

    const bkkTs = extractPFLogBkkTimestamp_(row, ed);
    if (evtType === 'CANCELLED' && txId) {
      cancelledTxIds[txId] = true;
    }

    return { idx, row, txId, evtType, action, empId, ed, bkkTs };
  });

  // Track Web App enrollments (<= winEnd) and post-window withdrawals (> winEnd)
  const webappEnrollByEmp = {};
  const postWindowWithdrawalsByEmp = {};

  parsedLogs.forEach(item => {
    if (cancelledTxIds[item.txId] || item.evtType !== 'SUBMITTED') return;
    const ts = item.bkkTs;
    const empId = item.empId;
    if (item.action === 'Enroll' && ts && ts.getTime() <= winEnd.getTime()) {
      webappEnrollByEmp[empId] = ts;
    }
    if (item.action === 'Withdraw' && ts && ts.getTime() > winEnd.getTime()) {
      postWindowWithdrawalsByEmp[empId] = (postWindowWithdrawalsByEmp[empId] || 0) + 1;
    }
  });

  // 2. Filter to active payroll actions inside [winStart, winEnd]
  let skippedBeneficiary = 0;
  let skippedCancelled = 0;
  let skippedOutOfWindow = 0;
  const activeItems = [];
  const warnings = [];
  const notices = [];

  parsedLogs.forEach(item => {
    const { action, evtType, txId, bkkTs: ts } = item;
    if (evtType === 'CANCELLED' || evtType !== 'SUBMITTED') return;

    const inWindow = !ts || (ts.getTime() >= winStart.getTime() && ts.getTime() <= winEnd.getTime());

    if (txId && cancelledTxIds[txId]) {
      if (inWindow) skippedCancelled++;
      return;
    }
    if (action === 'Update Beneficiaries') {
      if (inWindow) skippedBeneficiary++;
      return;
    }
    if (ts && !inWindow) {
      skippedOutOfWindow++;
      return;
    }
    if (action !== 'Enroll' && action !== 'Change Plan' && action !== 'Withdraw') {
      warnings.push(`Unknown Action '${action}' for EMPNO ${item.empId} (TX ${txId}) — skipped.`);
      return;
    }
    activeItems.push(item);
  });

  // Warn if any employee has >1 active payroll action in the same window
  const empActionCounts = {};
  activeItems.forEach(x => {
    empActionCounts[x.empId] = (empActionCounts[x.empId] || 0) + 1;
  });
  Object.keys(empActionCounts).forEach(empId => {
    if (empActionCounts[empId] > 1) {
      const acts = activeItems
        .filter(x => String(x.empId) === empId)
        .map(x => `${x.action} (${x.txId})`)
        .join(', ');
      warnings.push(`EMPNO ${empId} has ${empActionCounts[empId]} active payroll actions in this window: ${acts}`);
    }
  });

  // 3. Transform each active log item into an output record
  const outputRecords = [];
  const missingUserIds = [];

  activeItems.forEach(item => {
    const { empId, action, row, ed } = item;
    const nv = ed.newValues || {};
    const pv = ed.priorValues || {};

    let u = usersById[empId];
    if (!u) {
      missingUserIds.push(empId);
      u = {};
    }
    const e = enrollsById[empId] || {};

    const company = u.Company || '';
    const workEmail = u.Work_Email || row.Email || '';
    const hireDt = stripTimeBkk_(parsePFCellDate_(u.Hire_Date));
    const firstEnrDt = stripTimeBkk_(parsePFCellDate_(e.First_Enrolled_Date));
    const lastWdDt = stripTimeBkk_(parsePFCellDate_(e.Last_Withdrawal_Date));

    let enrWdCount = parseInt(e.Withdrawal_Count || 0, 10) - (postWindowWithdrawalsByEmp[empId] || 0);
    if (enrWdCount < 0 || isNaN(enrWdCount)) enrWdCount = 0;

    let effFrom = null;
    let effTo = null;
    let memberDate = null;
    let empRate = null;
    let reasonType = '';
    let invPlan = '';
    let remark = '';

    if (action === 'Enroll') {
      // Company Rehire Rule: if Last_Withdrawal_Date < Hire_Date, reset to 1st New Application
      if (enrWdCount > 0 && hireDt && lastWdDt && dateOnlyCmpBkk_(lastWdDt, hireDt) < 0) {
        notices.push(
          `EMPNO ${empId} (Company Rehire): Last_Withdrawal_Date '${fmtYmd_(lastWdDt)}' < Hire_Date '${fmtYmd_(hireDt)}' ` +
          `(stale Withdrawal_Count=${enrWdCount}) -> reset to '1st New Application' / 'NEWMEMBER' with EFFECTIVE_FROM '${fmtYmd_(hireDt)}'`
        );
        enrWdCount = 0;
      }

      const appNum = enrWdCount + 1;
      const ordLabel = PF_ORDINAL[appNum] || `${appNum}th`;
      remark = `${ordLabel} New Application`;
      reasonType = PF_REASON_BY_MEMBERSHIP[appNum] || `${appNum}THMEMBER`;
      memberDate = firstOfMonth;
      effFrom = appNum === 1 ? hireDt : firstOfMonth;
      const rawPlan = (nv.Current_Plan !== undefined && nv.Current_Plan !== '') ? nv.Current_Plan : row.Selected_Plan;
      empRate = parsePFRateInt_(rawPlan);
      invPlan = nv.Investment_Plan || row.Investment_Plan || '';

    } else if (action === 'Change Plan') {
      remark = 'Change %';
      reasonType = '';
      const rawPlan = (nv.Current_Plan !== undefined && nv.Current_Plan !== '') ? nv.Current_Plan : row.Selected_Plan;
      empRate = parsePFRateInt_(rawPlan);
      const rawCurEnr = parsePFCellDate_(e.Current_Enrolled_Date);
      effFrom = resolveExistingEffectiveFrom_(
        empId, enrWdCount + 1, rawCurEnr, hireDt, webappEnrollByEmp[empId], notices, remark
      );

    } else if (action === 'Withdraw') {
      const wdNum = parseInt(
        (nv.Withdrawal_Count !== undefined && nv.Withdrawal_Count !== '') ? nv.Withdrawal_Count : (enrWdCount || 1),
        10
      );
      if (wdNum > 1 && hireDt && firstEnrDt && daysDiffBkk_(hireDt, firstEnrDt) > 30) {
        warnings.push(
          `EMPNO ${empId} (Withdraw): First_Enrolled_Date '${fmtYmd_(firstEnrDt)}' is before Hire_Date '${fmtYmd_(hireDt)}' ` +
          `(Withdrawal_Count=${wdNum}). Verify if employee is a company rehire with stale Withdrawal_Count!`
        );
      }
      const ordLabel = PF_ORDINAL[wdNum] || `${wdNum}th`;
      remark = `${ordLabel} Withdrawal`;
      reasonType = PF_REASON_BY_MEMBERSHIP[wdNum] || `${wdNum}THMEMBER`;
      effTo = lastOfMonth;

      const priorCurDt = isoUtcToBkk_(pv.Current_Enrolled_Date) || parsePFCellDate_(e.Current_Enrolled_Date);
      effFrom = resolveExistingEffectiveFrom_(
        empId, wdNum, priorCurDt, hireDt, webappEnrollByEmp[empId], notices, remark
      );
    }

    outputRecords.push({
      idx: item.idx,
      rec: {
        EMPNO: empId,
        PROVFUND_ID: PF_REPORT_PROVFUND_ID,
        MEMBER_NO: '',
        EFFECTIVE_FROM: effFrom,
        EFFECTIVE_TO: effTo,
        MEMBER_DATE: memberDate,
        USE_EMPLOYEE_POLICY_RATE: 'Chose Other Rate',
        EMPLOYEE_RATE: empRate !== null ? empRate : '',
        USE_EMPLOYER_POLICY_RATE: 'Y',
        EMPLOYER_RATE: '',
        REASON_TYPE: reasonType,
        INVESTMENT_PLAN: invPlan,
        STATUS: 'Y',
        remark: remark,
        Company: company,
        'Work Email': workEmail
      }
    });
  });

  if (missingUserIds.length > 0) {
    warnings.push(`EMPNOs missing from Users sheet: ${missingUserIds.join(', ')}`);
  }

  // 4. Sort by remark group order, then original chronological Log order
  outputRecords.sort((a, b) => {
    const oa = PF_REMARK_SORT_ORDER[a.rec.remark] || 99;
    const ob = PF_REMARK_SORT_ORDER[b.rec.remark] || 99;
    return oa !== ob ? oa - ob : a.idx - b.idx;
  });

  // 5. Group by Company
  const byCompany = {};
  outputRecords.forEach(({ rec }) => {
    const compName = rec.Company || '';
    let compCode = PF_COMPANY_MAP[compName];
    if (!compCode) {
      compCode = compName ? compName.split(/\s+/)[0].toUpperCase() : 'UNKNOWN';
      warnings.push(`Unmapped Company '${compName}' for EMPNO ${rec.EMPNO} -> routing to '${compCode}'`);
    }
    if (!byCompany[compCode]) byCompany[compCode] = [];
    byCompany[compCode].push(rec);
  });

  // 6. Load per-company config from Report_Config sheet (fallback to Config.gs defaults)
  const companyConfig = loadPFCompanyConfig_(ss);
  const allCompanyCodes = Array.from(new Set([...Object.keys(companyConfig), ...Object.keys(byCompany)])).sort();
  const companyCounts = {};
  const companyOutputs = {};

  allCompanyCodes.forEach(code => {
    const rows = byCompany[code] || [];
    const cfg = companyConfig[code] || {
      folderId: PF_REPORT_FOLDER_ID,
      recipients: PF_REPORT_RECIPIENTS
    };

    const outSs = writePFCompanySpreadsheet_(period, code, rows, cfg.folderId);
    const ssUrl = outSs.getUrl();
    const folderUrl = `https://drive.google.com/drive/folders/${cfg.folderId}`;

    const breakdown = {};
    rows.forEach(r => {
      breakdown[r.remark] = (breakdown[r.remark] || 0) + 1;
    });
    companyCounts[code] = { total: rows.length, breakdown };
    companyOutputs[code] = { spreadsheetName: outSs.getName(), spreadsheetUrl: ssUrl, folderUrl };

    sendPFCompanyEmail_({
      period,
      companyCode: code,
      winStart: fmtYmdHms_(winStart),
      winEnd: fmtYmdHms_(winEnd),
      spreadsheetUrl: ssUrl,
      folderUrl,
      recipients: cfg.recipients,
      totalRows: rows.length,
      breakdown,
      warnings,
      notices
    });
  });

  const summary = {
    period,
    winStart: fmtYmdHms_(winStart),
    winEnd: fmtYmdHms_(winEnd),
    totalLogRows: rawLogs.length,
    skippedOutOfWindow,
    skippedCancelled,
    skippedBeneficiary,
    totalRows: outputRecords.length,
    companyCounts,
    companyOutputs,
    warnings,
    notices
  };

  Logger.log(JSON.stringify(summary, null, 2));
  return summary;
}

// ==========================================
// GOOGLE SPREADSHEET WRITER & EMAIL
// ==========================================

function loadPFCompanyConfig_(ss) {
  const config = {};
  const sheet = ss.getSheetByName(SHEET_REPORT_CONFIG);
  if (!sheet) return config;

  const rows = loadPFSheetRows_(sheet);
  rows.forEach(r => {
    const code = String(r.Company || '').trim().toUpperCase();
    if (!code) return;
    const rawFolder = String(r.Folder_ID || '').trim();
    const folderMatch = rawFolder.match(/\/folders\/([a-zA-Z0-9_-]+)/);
    const folderId = (folderMatch ? folderMatch[1] : rawFolder) || PF_REPORT_FOLDER_ID;
    const rawRecip = String(r.Recipients || '').trim();
    const recipients = rawRecip
      ? rawRecip.split(',').map(s => s.trim()).filter(Boolean)
      : PF_REPORT_RECIPIENTS;
    config[code] = { folderId, recipients };
  });
  return config;
}

function writePFCompanySpreadsheet_(period, companyCode, rows, folderId) {
  const fileName = `${companyCode}_PF_UPDATE_${period}`;
  const folder = DriveApp.getFolderById(folderId);

  // Trash any existing spreadsheet with the same name in the target folder
  const existing = folder.getFilesByName(fileName);
  while (existing.hasNext()) {
    existing.next().setTrashed(true);
  }

  const outSs = SpreadsheetApp.create(fileName);
  DriveApp.getFileById(outSs.getId()).moveTo(folder);

  const sheet = outSs.getSheets()[0];
  sheet.setName(companyCode);

  const values = [PF_OUTPUT_HEADERS];
  if (rows.length === 0) {
    const emptyRow = new Array(PF_OUTPUT_HEADERS.length).fill('');
    emptyRow[0] = 'No data this month';
    values.push(emptyRow);
  } else {
    rows.forEach(rec => {
      values.push(PF_OUTPUT_HEADERS.map(h => {
        const v = rec[h];
        return v === undefined || v === null ? '' : v;
      }));
    });
  }

  const range = sheet.getRange(1, 1, values.length, PF_OUTPUT_HEADERS.length);
  range.setValues(values);
  range.setFontFamily('Arial').setFontSize(10);
  sheet.getRange(1, 1, 1, PF_OUTPUT_HEADERS.length).setFontWeight('bold');
  sheet.setFrozenRows(1);

  if (rows.length > 0) {
    [4, 5, 6].forEach(colIdx => {
      sheet.getRange(2, colIdx, rows.length, 1).setNumberFormat('mm-dd-yy');
    });
  }

  sheet.autoResizeColumns(1, PF_OUTPUT_HEADERS.length);
  return outSs;
}

function sendPFCompanyEmail_(info) {
  const recipients = (info.recipients || []).join(',');
  if (!recipients) return;

  const subject = `[Provident Fund] Monthly Report ${info.period} - ${info.companyCode}`;
  const lines = [
    `Provident Fund Monthly Report — Period ${info.period} (${info.companyCode})`,
    `Cut-off Window: ${info.winStart} to ${info.winEnd} (${PF_REPORT_TIMEZONE})`,
    '',
    `Google Sheet: ${info.spreadsheetUrl}`,
    `Drive Folder: ${info.folderUrl}`,
    ''
  ];

  if (info.totalRows === 0) {
    lines.push('Total Records: 0 (No data this month)');
  } else {
    lines.push(`Total Records: ${info.totalRows}`);
    Object.keys(info.breakdown).forEach(k => {
      lines.push(`  - ${k}: ${info.breakdown[k]}`);
    });
  }

  if (info.warnings && info.warnings.length > 0) {
    lines.push('', `--- Warnings (${info.warnings.length}) ---`);
    info.warnings.forEach(w => lines.push(`  [WARNING] ${w}`));
  }

  if (info.notices && info.notices.length > 0) {
    lines.push('', `--- Auto-Fix Notices (${info.notices.length}) ---`);
    info.notices.forEach(n => lines.push(`  [NOTICE] ${n}`));
  }

  MailApp.sendEmail({
    to: recipients,
    subject: subject,
    body: lines.join('\n')
  });
}

// ==========================================
// EFFECTIVE_FROM & DATE HELPERS
// ==========================================

function resolveExistingEffectiveFrom_(empId, membershipNum, rawCurEnr, hireDt, webappEnrollTs, notices, actionLabel) {
  if (!rawCurEnr && !webappEnrollTs) return null;

  const refDt = webappEnrollTs || rawCurEnr;
  let hasTime = false;
  if (rawCurEnr) {
    const hms = Utilities.formatDate(rawCurEnr, PF_REPORT_TIMEZONE, 'HH:mm:ss');
    hasTime = hms !== '00:00:00';
  }
  const launchDt = parseYmdBkk_(PF_WEB_APP_LAUNCH_DATE);
  const isWebApp = Boolean(webappEnrollTs) || hasTime || (rawCurEnr && dateOnlyCmpBkk_(rawCurEnr, launchDt) >= 0);

  if (!isWebApp) {
    return stripTimeBkk_(rawCurEnr);
  }

  let adjusted = null;
  if (membershipNum === 1) {
    adjusted = hireDt;
  } else {
    adjusted = effectivePayrollMonthFirst_(refDt);
  }

  const rawClean = rawCurEnr ? stripTimeBkk_(rawCurEnr) : null;
  if (adjusted && (!rawClean || dateOnlyCmpBkk_(adjusted, rawClean) !== 0)) {
    notices.push(
      `EMPNO ${empId} (${actionLabel}): Web-App Current_Enrolled_Date '${fmtYmdHms_(rawCurEnr)}' -> ` +
      `Payroll EFFECTIVE_FROM '${fmtYmd_(adjusted)}'`
    );
  }
  return adjusted;
}

function getDefaultPFPeriod_() {
  const now = new Date();
  const y = parseInt(Utilities.formatDate(now, PF_REPORT_TIMEZONE, 'yyyy'), 10);
  const m = parseInt(Utilities.formatDate(now, PF_REPORT_TIMEZONE, 'MM'), 10);
  const d = parseInt(Utilities.formatDate(now, PF_REPORT_TIMEZONE, 'dd'), 10);

  let targetY = y;
  let targetM = m;
  if (d < 16) {
    targetM -= 1;
    if (targetM < 1) {
      targetM = 12;
      targetY -= 1;
    }
  }
  return String(targetY).slice(-2) + String(targetM).padStart(2, '0');
}

function parsePFPeriod_(periodStr) {
  if (!/^\d{4}$/.test(periodStr)) {
    throw new Error(`Invalid period '${periodStr}'. Expected YYMM (e.g. '2612').`);
  }
  const yy = parseInt(periodStr.slice(0, 2), 10);
  const mm = parseInt(periodStr.slice(2), 10);
  if (mm < 1 || mm > 12) {
    throw new Error(`Invalid month in period '${periodStr}'.`);
  }
  return { year: 2000 + yy, month: mm };
}

function getPFCutoffWindow_(year, month) {
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const winStart = makeBkkDate_(prevYear, prevMonth, 16, 0, 0, 0);
  const winEnd = makeBkkDate_(year, month, 15, 23, 59, 59);
  winEnd.setMilliseconds(999);
  return { winStart, winEnd };
}

function makeBkkDate_(year, month, day, hour, min, sec) {
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T` +
    `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}+07:00`;
  return new Date(iso);
}

function parseYmdBkk_(ymdStr) {
  const parts = ymdStr.split('-').map(Number);
  return makeBkkDate_(parts[0], parts[1], parts[2], 0, 0, 0);
}

function stripTimeBkk_(dt) {
  if (!dt) return null;
  const ymd = Utilities.formatDate(dt, PF_REPORT_TIMEZONE, 'yyyy-MM-dd');
  return parseYmdBkk_(ymd);
}

function dateOnlyCmpBkk_(a, b) {
  const sa = Utilities.formatDate(a, PF_REPORT_TIMEZONE, 'yyyy-MM-dd');
  const sb = Utilities.formatDate(b, PF_REPORT_TIMEZONE, 'yyyy-MM-dd');
  return sa < sb ? -1 : (sa > sb ? 1 : 0);
}

function daysDiffBkk_(a, b) {
  const da = stripTimeBkk_(a);
  const db = stripTimeBkk_(b);
  return Math.round((da.getTime() - db.getTime()) / 86400000);
}

function fmtYmd_(dt) {
  return dt ? Utilities.formatDate(dt, PF_REPORT_TIMEZONE, 'yyyy-MM-dd') : '';
}

function fmtYmdHms_(dt) {
  return dt ? Utilities.formatDate(dt, PF_REPORT_TIMEZONE, 'yyyy-MM-dd HH:mm:ss') : '';
}

function effectivePayrollMonthFirst_(submittedBkk) {
  let y = parseInt(Utilities.formatDate(submittedBkk, PF_REPORT_TIMEZONE, 'yyyy'), 10);
  let m = parseInt(Utilities.formatDate(submittedBkk, PF_REPORT_TIMEZONE, 'MM'), 10);
  const d = parseInt(Utilities.formatDate(submittedBkk, PF_REPORT_TIMEZONE, 'dd'), 10);
  if (d > 15) {
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return makeBkkDate_(y, m, 1, 0, 0, 0);
}

function isoUtcToBkk_(val) {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function parsePFCellDate_(val) {
  if (val === null || val === undefined || val === '') return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function extractPFLogBkkTimestamp_(row, ed) {
  const nv = ed.newValues || {};
  const keys = ['Current_Enrolled_Date', 'Last_Plan_Change_Date', 'Last_Withdrawal_Date'];
  for (let i = 0; i < keys.length; i++) {
    if (nv[keys[i]]) {
      const dt = isoUtcToBkk_(nv[keys[i]]);
      if (dt) return dt;
    }
  }
  if (ed.cancelledAt) {
    const dt = isoUtcToBkk_(ed.cancelledAt);
    if (dt) return dt;
  }
  return parsePFCellDate_(row.Timestamp);
}

function normalizePFEmpId_(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Math.trunc(val);
  const s = String(val).trim();
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  return s || null;
}

function parsePFRateInt_(val) {
  if (val === null || val === undefined || val === '') return null;
  let f;
  if (typeof val === 'string') {
    const s = val.trim();
    if (!s) return null;
    if (s.endsWith('%')) return Math.round(parseFloat(s.slice(0, -1)));
    f = parseFloat(s);
  } else {
    f = Number(val);
  }
  if (isNaN(f)) return null;
  return f <= 1.0 ? Math.round(f * 100) : Math.round(f);
}

function loadPFSheetRows_(sheet) {
  if (!sheet) return [];
  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return [];
  const headers = data[0].map((h, i) => (h !== null && h !== '' ? String(h).trim() : `col_${i}`));
  const rows = [];
  for (let r = 1; r < data.length; r++) {
    const rowArr = data[r];
    const isEmpty = rowArr.every(x => x === null || x === '');
    if (isEmpty) continue;
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = rowArr[c];
    }
    rows.push(obj);
  }
  return rows;
}
