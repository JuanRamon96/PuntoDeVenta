// VentasTool Offline: muestra la misma interfaz web y responde las peticiones a "index.php" desde la base local.
const { app, BrowserWindow, protocol, net, Menu, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const db = require('./servidor/db');
const rutas = require('./servidor/rutas');

require('./compat-electron22');

const WEB = path.join(__dirname, 'web');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
]);

// Un solo programa abierto a la vez: dos ventanas escribiendo la misma base la dañarían
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

let ventana = null;

function crearVentana() {
  ventana = new BrowserWindow({
    width: 1366,
    height: 860,
    minWidth: 1024,
    minHeight: 640,
    title: 'VentasTool',
    icon: path.join(WEB, 'vistas/assets/images/logos/v.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, spellcheck: false }
  });
  ventana.maximize();
  ventana.loadURL('app://pos/index.php');

  ventana.webContents.setWindowOpenHandler(({ url }) => {
    // Tickets (venta, corte, reimpresión): se imprimen directo en la impresora configurada, sin diálogo ni vista previa
    if (url.startsWith('app://') && url.includes('/controladores/pdf/')) {
      imprimir(url).catch((e) => avisarError(e.message));
      return { action: 'deny' };
    }
    if (url.startsWith('app://')) {
      return { action: 'allow' };
    }
    // Ligas externas (ej. mapas) en el navegador del sistema
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

function avisarError(mensaje) {
  if (ventana) {
    ventana.webContents.executeJavaScript(`Swal.fire({ icon: 'error', title: 'No se pudo imprimir', html: ${JSON.stringify(mensaje)} + '<br><br>Revisa la impresora en el menú <b>Impresora</b>.' })`).catch(() => {});
  }
}

// Carga el ticket en una ventana oculta y lo manda a la impresora con el ancho de papel configurado
async function imprimir(url) {
  const cfg = rutas.configImpresora();
  const hoja = new BrowserWindow({ show: false, width: 600, height: 900, webPreferences: { contextIsolation: true } });
  try {
    await hoja.loadURL(url + (url.includes('?') ? '&' : '?') + 'impresion=1');
    // Espera fuentes e imágenes (logo) antes de medir el alto
    const altoPx = await hoja.webContents.executeJavaScript(`document.fonts.ready
      .then(() => Promise.all([...document.images].map((i) => i.complete ? 1 : new Promise((r) => { i.onload = i.onerror = r; }))))
      .then(() => Math.ceil(document.documentElement.getBoundingClientRect().height))`);
    const altoMm = Math.max(60, Math.ceil((altoPx * 25.4) / 96) + 5);
    await new Promise((resolve, reject) => {
      hoja.webContents.print({
        silent: true,
        printBackground: true,
        deviceName: cfg.nombre || '',
        copies: cfg.copias,
        margins: { marginType: 'none' },
        pageSize: { width: cfg.ancho * 1000, height: altoMm * 1000 }
      }, (ok, motivo) => (ok ? resolve() : reject(new Error(motivo === 'Print job canceled' ? 'Se canceló la impresión.' : `La impresora respondió: ${motivo || 'error desconocido'}.`))));
    });
  } finally {
    hoja.destroy();
  }
}

// ---- Báscula (Web Serial) ----
// Electron no trae el selector de puertos de Chrome: sin esto navigator.serial.requestPort() falla siempre.
// Se muestra una lista dentro de la misma ventana; el puerto elegido la vez anterior aparece ya seleccionado.
// Mientras la app siga abierta, al abrir "Granel" se reconecta sola (getPorts) sin volver a preguntar.
function archivoBascula() {
  return path.join(app.getPath('userData'), 'bascula.json');
}

function basculaGuardada() {
  try {
    return JSON.parse(fs.readFileSync(archivoBascula(), 'utf8'));
  } catch (e) {
    return null;
  }
}

function mismoPuerto(a, b) {
  if (!a || !b) {
    return false;
  }
  if (a.vendorId && b.vendorId) {
    return String(a.vendorId) === String(b.vendorId) && String(a.productId) === String(b.productId) &&
      (!a.serialNumber || !b.serialNumber || a.serialNumber === b.serialNumber);
  }
  return !!a.portName && a.portName === b.portName;
}

async function elegirPuerto(puertos, webContents) {
  if (!puertos.length) {
    return '';
  }
  const guardada = basculaGuardada();
  const opciones = {};
  let preseleccion = puertos[0].portId;
  for (const p of puertos) {
    opciones[p.portId] = p.displayName && p.portName && !p.displayName.includes(p.portName)
      ? `${p.displayName} (${p.portName})`
      : (p.displayName || p.portName || p.portId);
    if (mismoPuerto(guardada, p)) {
      preseleccion = p.portId;
    }
  }
  const elegido = await webContents.executeJavaScript(`Swal.fire({
    title: 'Elige el puerto de la báscula',
    text: 'Si no sabes cuál es, desconecta la báscula y vuelve a abrir esta lista: el que desaparezca es el de la báscula.',
    input: 'select',
    inputOptions: ${JSON.stringify(opciones)},
    inputValue: ${JSON.stringify(preseleccion)},
    showCancelButton: true,
    confirmButtonText: 'Conectar',
    cancelButtonText: 'Cancelar'
  }).then((r) => (r.isConfirmed ? r.value : ''))`);
  const puerto = puertos.find((p) => p.portId === elegido);
  if (puerto) {
    const { portName, vendorId, productId, serialNumber, displayName } = puerto;
    fs.writeFileSync(archivoBascula(), JSON.stringify({ portName, vendorId, productId, serialNumber, displayName }));
  }
  return puerto ? puerto.portId : '';
}

function configurarBascula(ses) {
  ses.on('select-serial-port', (event, lista, webContents, callback) => {
    event.preventDefault();
    const puertos = [...lista];
    const agregado = (e, p) => puertos.push(p);
    const quitado = (e, p) => {
      const i = puertos.findIndex((x) => x.portId === p.portId);
      if (i >= 0) {
        puertos.splice(i, 1);
      }
    };
    ses.on('serial-port-added', agregado);
    ses.on('serial-port-removed', quitado);
    // Windows a veces avisa de los puertos un instante después
    new Promise((r) => setTimeout(r, puertos.length ? 0 : 1500))
      .then(() => {
        ses.removeListener('serial-port-added', agregado);
        ses.removeListener('serial-port-removed', quitado);
        return elegirPuerto(puertos, webContents);
      })
      .then((id) => callback(id || ''))
      .catch((e) => {
        console.error(e);
        callback('');
      });
  });
}

function archivoEstatico(ruta) {
  // Fotos de productos, logo y clasificaciones se bajan a la carpeta de datos del equipo
  const descargadas = path.join(app.getPath('userData'), 'imagenes');
  for (const carpeta of ['productos', 'configuracion', 'clasificaciones', 'usuarios']) {
    const prefijo = `vistas/assets/images/${carpeta}/`;
    if (ruta.startsWith(prefijo)) {
      const local = path.join(descargadas, carpeta, path.basename(ruta));
      if (fs.existsSync(local)) {
        return local;
      }
    }
  }
  const archivo = path.normalize(path.join(WEB, ruta));
  return archivo.startsWith(WEB) && fs.existsSync(archivo) && fs.statSync(archivo).isFile() ? archivo : null;
}

async function manejar(request) {
  const url = new URL(request.url);
  const ruta = decodeURIComponent(url.pathname.replace(/^\/+/, '')) || 'index.php';

  if (ruta.endsWith('.php')) {
    const params = Object.fromEntries(url.searchParams);
    if (request.method === 'POST') {
      if ((request.headers.get('content-type') || '').includes('multipart/form-data')) {
        // Formularios con archivo (p. ej. comprobante de pago): los archivos no se guardan en el equipo
        for (const [clave, valor] of (await request.formData()).entries()) {
          if (typeof valor === 'string') {
            params[clave] = valor;
          }
        }
      } else {
        Object.assign(params, Object.fromEntries(new URLSearchParams(await request.text())));
      }
    }
    let cuerpo;
    try {
      cuerpo = await rutas.atender(ruta, request.method, params);
    } catch (e) {
      console.error(e);
      cuerpo = 'Error: ' + e.message;
    }
    return new Response(cuerpo, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  }

  const archivo = archivoEstatico(ruta);
  if (!archivo) {
    return new Response('No encontrado', { status: 404 });
  }
  return net.fetch(pathToFileURL(archivo).toString());
}

app.on('second-instance', () => {
  if (ventana) {
    if (ventana.isMinimized()) {
      ventana.restore();
    }
    ventana.focus();
  }
});

app.whenReady().then(async () => {
  // En Mac sin menú de Edición no funcionan copiar/pegar con Cmd
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]) : null);
  await session.defaultSession.clearCache(); // al actualizar la app se usan sus archivos nuevos
  await db.abrir(path.join(app.getPath('userData'), 'ventastool.sqlite'));
  rutas.iniciar({
    carpetaDatos: app.getPath('userData'),
    web: WEB,
    version: app.getVersion(),
    impresoras: () => ventana.webContents.getPrintersAsync(),
    imprimir
  });
  protocol.handle('app', manejar);
  configurarBascula(session.defaultSession);
  crearVentana();
});

app.on('window-all-closed', () => app.quit());
