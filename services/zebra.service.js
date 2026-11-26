// services/zebra.service.js

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, execFileSync } = require('child_process');

const RF_DIAGNOSTIC_MAX_BYTES = 5 * 1024 * 1024;
const RF_DIAGNOSTIC_DIR = path.join(__dirname, '..', 'logs');
const RF_DIAGNOSTIC_PATH = path.join(RF_DIAGNOSTIC_DIR, 'rf-print-diagnostics.jsonl');
let rfDiagnosticQueue = Promise.resolve();
const WINDOWS_PRINTER_NAME = 'flejes';
const PRINTER_MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
let printerModelCache = null;

// ------------------------------------------------
// CONFIG
// ------------------------------------------------
const TEMPLATE_PATH =
  path.join(__dirname, '/zpl/etiqueta_60x32_base.zpl');

const PRINTER_SHARE =
  process.env.ZEBRA_SHARE_PATH || '\\\\localhost\\Zebra';

function identifyPrinterModel(driverName) {
  const driver = String(driverName || '').toUpperCase();
  if (driver.includes('GC420')) return 'GC420T';
  if (driver.includes('ZD220')) return 'ZD220T';
  return 'UNKNOWN';
}

function commandForPrinterModel(model) {
  return model === 'ZD220T' ? '^ML' : '^MMT';
}

function detectPrinterModel() {
  const nowMs = Date.now();
  if (printerModelCache && nowMs - printerModelCache.detectedAt < PRINTER_MODEL_CACHE_TTL_MS) {
    return printerModelCache;
  }

  const command = [
    `Get-Printer -Name '${WINDOWS_PRINTER_NAME}' -ErrorAction Stop`,
    'Select-Object Name, DriverName, PortName, ShareName',
    'ConvertTo-Json -Compress'
  ].join(' | ');

  try {
    const raw = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', command],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    ).trim();

    if (!raw) {
      throw new Error(`Windows no devolvió la impresora "${WINDOWS_PRINTER_NAME}"`);
    }

    const printer = JSON.parse(raw);
    const model = identifyPrinterModel(printer.DriverName);
    const zplCommand = commandForPrinterModel(model);

    console.log(`[ZEBRA] Impresora Windows: ${printer.Name || WINDOWS_PRINTER_NAME}`);
    console.log(`[ZEBRA] Driver detectado: ${printer.DriverName || '(sin driver)'}`);
    if (model === 'UNKNOWN') {
      console.warn(`[ZEBRA] Modelo no reconocido. Se mantiene fallback ^MMT. Driver: ${printer.DriverName || '(sin driver)'}`);
    } else {
      console.log(`[ZEBRA] Modelo identificado: ${model}`);
    }
    console.log(`[ZEBRA] Comando ZPL seleccionado: ${zplCommand}`);

    printerModelCache = {
      detectedAt: nowMs,
      printer,
      model,
      zplCommand
    };
    return printerModelCache;
  } catch (error) {
    const reason = error?.message || String(error);
    console.warn(`[ZEBRA] No se pudo detectar la impresora "${WINDOWS_PRINTER_NAME}". Se mantiene fallback ^MMT. Motivo: ${reason}`);
    printerModelCache = {
      detectedAt: nowMs,
      printer: null,
      model: 'UNKNOWN',
      zplCommand: '^MMT'
    };
    return printerModelCache;
  }
}

// ------------------------------------------------
// HELPERS
// ------------------------------------------------
function toNumber(val) {
  if (val === null || val === undefined) return null;
  return typeof val === 'number' ? val : Number(val);
}

function fmtCLP(val) {
  const n = toNumber(val);
  if (n === null) return '$0';
  return '$' + Math.round(n).toLocaleString('es-CL');
}

function formatDateCL(date) {
  if (!date) return '';

  // ✅ Si ya viene en formato DD/MM/YYYY, devolver tal cual
  if (typeof date === 'string') {
    const s = date.trim();
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) {
      return s;
    }

    // ✅ Si viene en formato YYYY-MM-DD
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) {
      return `${m[3]}/${m[2]}/${m[1]}`;
    }

    // Limpiar textos como
    date = s.replace(/\s*\(.*\)$/, '');
  }

  const d = new Date(date);
  if (isNaN(d.getTime())) return '';

  return `${String(d.getUTCDate()).padStart(2,'0')}/${
    String(d.getUTCMonth() + 1).padStart(2,'0')
  }/${d.getUTCFullYear()}`;
}

function countCommand(zpl, command) {
  return (zpl.match(new RegExp(`\\${command}`, 'g')) || []).length;
}

function hasDynamicControlCharacter(value) {
  return typeof value === 'string' && /[\\^~]/.test(value);
}

function dynamicValuesContainControlCharacters(product) {
  return [
    product?.producto,
    product?.sku,
    product?.ean13,
    product?.codigoBarras,
    product?.unidadMedida,
    product?.validoHasta,
    product?.vigenciaFin
  ].some(hasDynamicControlCharacter);
}

function queueRfDiagnostic(event) {
  rfDiagnosticQueue = rfDiagnosticQueue.then(async () => {
    await fs.promises.mkdir(RF_DIAGNOSTIC_DIR, { recursive: true });

    try {
      const stat = await fs.promises.stat(RF_DIAGNOSTIC_PATH);
      if (stat.size >= RF_DIAGNOSTIC_MAX_BYTES) {
        const archivePath = path.join(
          RF_DIAGNOSTIC_DIR,
          `rf-print-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`
        );
        await fs.promises.rename(RF_DIAGNOSTIC_PATH, archivePath);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    await fs.promises.appendFile(
      RF_DIAGNOSTIC_PATH,
      `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`,
      'utf8'
    );
  }).catch((error) => {
    console.error('[RF-DIAGNOSTIC] No se pudo registrar diagnóstico:', error.message);
  });

  return rfDiagnosticQueue;
}

// ------------------------------------------------
// BUILD ZPL
// ------------------------------------------------
function buildEtiqueta(data) {

  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const zplPrintMode = detectPrinterModel().zplCommand;

  // -------------------------
  // Precios
  // -------------------------
  const precioNormalFmt = fmtCLP(data.precioNormal);
  const precioOfertaFmt = fmtCLP(data.precioOferta);

  const precioFinal = data.precioOferta
    ? precioOfertaFmt
    : precioNormalFmt;

  const mostrarPrecioNormal =
    data.precioOferta &&
    data.precioNormal &&
    data.precioNormal !== data.precioOferta;

  const precioNormalPrint = mostrarPrecioNormal
    ? precioNormalFmt
    : '';

  const precioUnit = fmtCLP(data.precioUnitario);

  // -------------------------
  // Fecha (YA CORRECTA)
  // -------------------------
  const validoHasta = formatDateCL(
    data.validoHasta || data.vigenciaFin
  );

  // -------------------------
  // EAN (compatibilidad)
  // -------------------------
  const ean = data.ean13 || data.codigoBarras || '';

  return template
    .replace('{ZPL_PRINT_MODE}', zplPrintMode)
    .replace('{PRODUCTO}', data.producto || '')
    .replace('{PRECIO_NORMAL}', precioNormalPrint)
    .replace('{PRECIO}', precioFinal || '')
    .replace('{PRECIO_UNIT}', precioUnit || '')
    .replace('{UM}', data.unidadMedida || '')
    .replace(/{EAN13}/g, ean)
    .replace('{SKU}', data.sku || '')
    .replace('{FECHA}', validoHasta || '');
}

const LOTE_SIZE = 50;

// ------------------------------------------------
// PRINT RAW WINDOWS
// ------------------------------------------------
async function sendWindowsRaw(zpl, diagnosticContext = null) {
  const uniqueId = `${Date.now()}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const tmp = path.join(os.tmpdir(), `label_batch_${uniqueId}.zpl`);
  const expectedBytes = Buffer.byteLength(zpl, 'utf8');

  await fs.promises.writeFile(tmp, zpl, 'utf8');

  try {
    if (diagnosticContext?.rf) {
      let tempStat = null;
      try {
        tempStat = await fs.promises.stat(tmp);
      } catch (_) {
        // El resultado de la existencia se registra abajo.
      }

      await queueRfDiagnostic({
        type: 'raw_file_ready',
        printId: diagnosticContext.printId,
        batchNumber: diagnosticContext.batchNumber,
        filePath: path.basename(tmp),
        tempFileExists: Boolean(tempStat),
        tempFileBytes: tempStat?.size ?? null,
        expectedBytes,
        byteLengthMatches: tempStat?.size === expectedBytes
      });
    }

    await new Promise((resolve, reject) => {
      execFile(
        'cmd.exe',
        ['/d', '/c', 'copy', '/y', '/b', tmp, PRINTER_SHARE],
        { windowsHide: true },
        (err, stdout, stderr) => {
          if (diagnosticContext?.rf) {
            void queueRfDiagnostic({
              type: 'raw_send_result',
              printId: diagnosticContext.printId,
              batchNumber: diagnosticContext.batchNumber,
              expectedBytes,
              ok: !err,
              exitCode: err?.code ?? 0,
              errorMessage: err?.message ?? null,
              stdout: stdout || null,
              stderr: stderr || null
            });
          }

          if (err) reject(err);
          else resolve();
        }
      );
    });
  } finally {
    // Controlar y esperar el borrado del archivo temporal
    await fs.promises.unlink(tmp).catch(() => {});
  }
}

// ------------------------------------------------
// API
// ------------------------------------------------
async function printEtiquetaOferta(payload) {
  const zpl = buildEtiqueta(payload);
  await sendWindowsRaw(zpl);
  return {
    ok: true,
    recibidos: 1,
    etiquetasGeneradas: 1,
    lotesPreparados: 1,
    lotesEnviados: 1,
    etiquetasEnviadas: 1
  };
}

async function printEtiquetasBatch(productos = [], printContext = {}) {
  if (!Array.isArray(productos) || productos.length === 0) {
    return {
      ok: true,
      recibidos: 0,
      etiquetasGeneradas: 0,
      lotesPreparados: 0,
      lotesEnviados: 0,
      etiquetasEnviadas: 0
    };
  }

  // 1. Generar todas las etiquetas respetando exactamente el orden original
  const todasLasEtiquetas = [];
  for (const p of productos) {
    const qty = Math.max(1, Number(p.cantidad) || 1);
    const zpl = buildEtiqueta(p).trim();

    if (printContext.rf) {
      void queueRfDiagnostic({
        type: 'zpl_generated',
        printId: printContext.printId,
        batchNumber: printContext.batchNumber,
        sku: p?.sku ?? null,
        utf8Bytes: Buffer.byteLength(zpl, 'utf8'),
        xaCount: countCommand(zpl, '^XA'),
        xzCount: countCommand(zpl, '^XZ'),
        fdCount: countCommand(zpl, '^FD'),
        fsCount: countCommand(zpl, '^FS'),
        hasExpectedCommands: ['^XA', '^XZ', '^FD', '^FS'].every((command) => zpl.includes(command)),
        dynamicValuesContainControlCharacters: dynamicValuesContainControlCharacters(p)
      });
    }

    for (let i = 0; i < qty; i++) {
      todasLasEtiquetas.push(zpl);
    }
  }

  // 2. Concatenar en lotes de 50 etiquetas conservando bloques ^XA...^XZ
  const lotes = [];
  for (let i = 0; i < todasLasEtiquetas.length; i += LOTE_SIZE) {
    lotes.push(todasLasEtiquetas.slice(i, i + LOTE_SIZE));
  }

  let lotesEnviados = 0;
  let etiquetasEnviadas = 0;

  // 3. Enviar secuencialmente cada lote a Windows
  for (let idx = 0; idx < lotes.length; idx++) {
    const lote = lotes[idx];
    const zplConcat = lote.join('\n') + '\n';

    try {
      await sendWindowsRaw(zplConcat, printContext);
      lotesEnviados++;
      etiquetasEnviadas += lote.length;

      // Pausa controlada entre lotes para registro del spooler
      if (idx < lotes.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } catch (err) {
      console.error(`[ZEBRA] Error enviando lote ${idx + 1}/${lotes.length}:`, err.message);
      throw new Error(
        `Fallo al enviar lote ${idx + 1}/${lotes.length} (${etiquetasEnviadas}/${todasLasEtiquetas.length} etiquetas enviadas antes del error): ${err.message}`
      );
    }
  }

  return {
    ok: true,
    recibidos: productos.length,
    etiquetasGeneradas: todasLasEtiquetas.length,
    lotesPreparados: lotes.length,
    lotesEnviados,
    etiquetasEnviadas
  };
}

async function printEtiquetas(payload) {
  const lista = Array.isArray(payload) ? payload : [payload];
  return printEtiquetasBatch(lista);
}

module.exports = {
	buildEtiqueta,
  printEtiquetaOferta,
  printEtiquetasBatch,
  printEtiquetas,
  identifyPrinterModel,
  commandForPrinterModel,
  detectPrinterModel
};
