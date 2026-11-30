'use strict';
/* ============================================================================
   AGENTE WHATSAPP BONU 2026-11-30 — version 8.2 (reconstruido)
   ----------------------------------------------------------------------------
   - Atiende el WhatsApp de ayuda al cliente (322 270 0732) con Baileys.
   - Solo RESPONDE, nunca inicia chats.
   - Menu 1-5: productos, que es BonuGift, envios, como comprar, hablar con persona.
   - Catalogo REAL leido de Firestore (coleccion "productos", proyecto bonumktp).
   - Sesion espejada en Firestore config/agenteWA para sobrevivir reinicios de Render.
   - Si alguien pide humano, avisa por CallMeBot al 5216444374228 (env WHATSAPP_APIKEY).
   Rutas (con clave):
   - GET /agente-estado?k=CLAVE   -> JSON con el estado
   - GET /agente-qr?k=CLAVE       -> pagina con QR + codigo de vinculacion
   - GET /agente-reset?k=CLAVE    -> borra la sesion (requiere &si=1)
   Clave: env AGENTE_CLAVE o por defecto AGB-74K2-9013
   REGLA DE ORO: nunca prometer que el saldo cubre todo. Titular correcto:
   "PAGA HASTA 20% MENOS CON TU BONUGIFT" (tarjeta de $1,000 cubre 15-20%;
   la de $2,000 cubre hasta 25% en productos seleccionados).
   ============================================================================ */

const express = require('express');
const QRCode = require('qrcode');
const https = require('https');
const fs = require('fs');
const path = require('path');
const {
  default: makeWASocket,
  initAuthCreds,
  BufferJSON,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');

/* ----------------------------- constantes ---------------------------------- */
const VERSION_AGENTE = '8.3';
const CLAVE_DEFECTO = 'AGB-74K2-9013';
const PROYECTO_FS = process.env.FIRESTORE_PROJECT_ID || 'bonumktp';
const LLAVE_FS = process.env.FB_API_KEY || 'AIzaSyDtD_yOJgAJ5LvsIU-0zB5gEBiVJWsq7bE';
const NUMERO_AVISO = '5216444374228'; // WhatsApp de Alberto (CallMeBot)
const TELEFONO_VINCULAR = (process.env.AGENTE_TELEFONO || '523222700732').replace(/\D/g, '');
const ARCHIVO_SESION_LOCAL = path.join(process.cwd(), 'sesion-agente-bonu.json');
const ENVIO_FIJO = 150;
const ENVIO_GRATIS_DESDE = 999;
const LINK_TIENDA = 'https://xn--bon-joa.com/';

/* ----------------------------- utilidades ---------------------------------- */
function clave() { return process.env.AGENTE_CLAVE || CLAVE_DEFECTO; }

function normalizar(txt) {
  return String(txt || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function dinero(n) {
  if (n == null || isNaN(n)) return '';
  return '$' + Math.round(n).toLocaleString('es-MX');
}

// GET/HTTPS sencillo sin dependencias extra
function httpGet(url, tiempoMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: tiempoMs || 20000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return httpGet(new URL(res.headers.location, url).toString(), tiempoMs).then(resolve, reject);
      }
      let datos = '';
      res.setEncoding('utf8');
      res.on('data', (p) => { if (datos.length < 3000000) datos += p; });
      res.on('end', () => resolve({ status: res.statusCode, body: datos }));
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

function callMeBot(texto) {
  const claveCmb = process.env.WHATSAPP_APIKEY;
  if (!claveCmb) {
    console.error('[AGENTE] falta WHATSAPP_APIKEY, no puedo avisar por CallMeBot');
    return;
  }
  const url = 'https://api.callmebot.com/whatsapp.php?phone=' + NUMERO_AVISO +
    '&text=' + encodeURIComponent(texto) + '&apikey=' + claveCmb;
  const req = https.get(url, { timeout: 20000 }, (r) => r.resume());
  req.on('error', (e) => console.error('[AGENTE] callmebot:', e.message));
  req.on('timeout', () => req.destroy());
}

/* ------------------------ estado de sesion (Baileys) ------------------------
   Sesion espejada en Firestore (config/agenteWA) + copia local para que los
   reinicios de Render no borren la vinculacion. */
function crearEstadoSesion(firestoreAdmin) {
  let creds = null;
  let keys = {};
  let cargado = false;
  let recuperada = false; // true si la sesion venia guardada (no es nueva)
  let temporizador = null;

  function copiaLocal() {
    try {
      if (fs.existsSync(ARCHIVO_SESION_LOCAL)) {
        const datos = JSON.parse(fs.readFileSync(ARCHIVO_SESION_LOCAL, 'utf8'), BufferJSON.reviver);
        if (datos && datos.creds && !creds) { creds = datos.creds; keys = datos.keys || {}; }
      }
    } catch (e) { console.error('[AGENTE] sesion local ilegible:', e.message); }
  }

  async function cargar() {
    if (cargado) return;
    cargado = true;
    if (firestoreAdmin) {
      try {
        const snap = await Promise.race([
          firestoreAdmin.collection('config').doc('agenteWA').get(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout leyendo sesion de Firestore')), 8000))
        ]);
        if (snap.exists && snap.data() && snap.data().json) {
          const datos = JSON.parse(snap.data().json, BufferJSON.reviver);
          if (datos && datos.creds) { creds = datos.creds; keys = datos.keys || {}; recuperada = true; }
        }
      } catch (e) { console.error('[AGENTE] Firestore leer sesion:', e.message); }
    }
    copiaLocal();
    if (creds) recuperada = true;
    if (!creds) creds = initAuthCreds();
  }

  function guardarTodo() {
    try {
      fs.writeFileSync(ARCHIVO_SESION_LOCAL, JSON.stringify({ creds, keys }, BufferJSON.replacer));
    } catch (e) { console.error('[AGENTE] sesion local:', e.message); }
    if (!firestoreAdmin) return;
    let json;
    try { json = JSON.stringify({ creds, keys }, BufferJSON.replacer); } catch (e) { console.error('[AGENTE] sesion no serializable:', e.message); return; }
    firestoreAdmin.collection('config').doc('agenteWA')
      .set({ json, actualizado: new Date().toISOString() })
      .catch((e) => console.error('[AGENTE] Firestore guardar sesion:', e.message));
  }

  function programarGuardado() {
    if (temporizador) return;
    temporizador = setTimeout(() => { temporizador = null; guardarTodo(); }, 3000);
  }

  async function borrar() {
    // IMPORTANTE: nunca dejar creds en null. Baileys necesita un objeto creds
    // valido en cada reconexion; se borra el almacen y se genera sesion nueva.
    creds = initAuthCreds();
    keys = {};
    recuperada = false;
    try { if (fs.existsSync(ARCHIVO_SESION_LOCAL)) fs.unlinkSync(ARCHIVO_SESION_LOCAL); } catch (e) {}
    if (firestoreAdmin) {
      try { await firestoreAdmin.collection('config').doc('agenteWA').delete(); } catch (e) {}
    }
    guardarTodo();
  }

  const state = {
    get creds() { return creds; },
    keys: {
      get(tipo, ids) {
        const res = {};
        for (const id of ids) {
          const v = keys[tipo] && keys[tipo][id];
          if (v) res[id] = v;
        }
        return res;
      },
      async set(datos) {
        for (const tipo of Object.keys(datos)) {
          keys[tipo] = keys[tipo] || {};
          for (const id of Object.keys(datos[tipo] || {})) {
            const v = datos[tipo][id];
            if (v) keys[tipo][id] = v;
            else delete keys[tipo][id];
          }
        }
        programarGuardado();
      }
    },
    saveCreds() { programarGuardado(); }
  };

  return { cargar, borrar, state, recuperada: () => recuperada };
}

/* ------------------------------ catalogo ----------------------------------- */
let cacheCatalogo = { productos: [], cuando: 0 };
const CACHE_MS = 10 * 60 * 1000;

function campoNum(v) {
  if (v == null) return null;
  if ('integerValue' in v) { const n = parseInt(v.integerValue, 10); return isNaN(n) ? null : n; }
  if ('doubleValue' in v) { const n = parseFloat(v.doubleValue); return isNaN(n) ? null : n; }
  if ('stringValue' in v) { const n = parseFloat(v.stringValue); return isNaN(n) ? null : n; }
  return null;
}
function campoStr(v) { return v && typeof v.stringValue === 'string' ? v.stringValue : ''; }
function campoBool(v) { return !!(v && v.booleanValue === true); }

function parsearDocumento(doc) {
  const f = (doc && doc.fields) || {};
  let imagen = '';
  try {
    const valores = f.imagenes && f.imagenes.arrayValue && f.imagenes.arrayValue.values;
    if (valores && valores.length) imagen = campoStr(valores[0]);
  } catch (e) {}
  return {
    id: (doc.name || '').split('/').pop(),
    nombre: campoStr(f.nombre) || 'Producto bonu',
    categoria: campoStr(f.categoria),
    tipo: campoStr(f.tipo),
    precioFinal: campoNum(f.precioFinal),
    costoEnvio: ('costoEnvio' in f) ? campoNum(f.costoEnvio) : null,
    regalo: campoBool(f.regalo),
    pctBonuGift: campoNum(f.pctBonuGift) || 20,
    imagen
  };
}

async function leerCatalogo(forzar) {
  const ahora = Date.now();
  if (!forzar && cacheCatalogo.productos.length && (ahora - cacheCatalogo.cuando) < CACHE_MS) {
    return cacheCatalogo.productos;
  }
  const productos = [];
  let pageToken = '';
  for (let pagina = 0; pagina < 2; pagina++) {
    let url = 'https://firestore.googleapis.com/v1/projects/' + PROYECTO_FS +
      '/databases/(default)/documents/productos?pageSize=300&key=' + LLAVE_FS;
    if (pageToken) url += '&pageToken=' + encodeURIComponent(pageToken);
    const res = await httpGet(url, 20000);
    if (res.status !== 200) throw new Error('Firestore HTTP ' + res.status);
    const datos = JSON.parse(res.body);
    (datos.documents || []).forEach((d) => productos.push(parsearDocumento(d)));
    pageToken = datos.nextPageToken || '';
    if (!pageToken) break;
  }
  if (productos.length) cacheCatalogo = { productos, cuando: ahora };
  return productos;
}

function buscarProductos(lista, consulta) {
  const q = normalizar(consulta);
  const stop = new Set(['para', 'con', 'los', 'las', 'una', 'uno', 'que', 'del', 'por', 'quiero', 'busco']);
  const tokens = q.split(' ').filter((t) => t.length >= 3 && !stop.has(t));
  if (!tokens.length) return [];
  const resultados = [];
  for (const p of lista) {
    const pajar = normalizar(p.nombre + ' ' + p.categoria + ' ' + p.tipo);
    let puntos = 0;
    for (const t of tokens) if (pajar.includes(t)) puntos += 1;
    if (puntos > 0) resultados.push({ p, puntos });
  }
  resultados.sort((a, b) => (b.puntos - a.puntos) || ((a.p.precioFinal || 0) - (b.p.precioFinal || 0)));
  return resultados.map((r) => r.p);
}

function lineaProducto(p) {
  let envio;
  if (p.costoEnvio === 0) envio = 'ENVIO GRATIS';
  else if (p.costoEnvio != null && p.costoEnvio > 0) envio = 'envio ' + dinero(p.costoEnvio);
  else envio = 'envio ' + dinero(ENVIO_FIJO) + ' (GRATIS en compras de ' + dinero(ENVIO_GRATIS_DESDE) + '+)';
  let linea = '* ' + p.nombre + '\n   ' + dinero(p.precioFinal) + ' MXN · ' + envio;
  if (p.regalo) linea += '\n   * PAGA HASTA ' + p.pctBonuGift + '% MENOS CON TU BONUGIFT';
  return linea;
}

/* ------------------------------- textos ------------------------------------ */
function textoMenu() {
  return [
    '*Hola! Soy el asistente de bonu.com*',
    'Te puedo ayudar con lo siguiente. Escribe el *numero* de lo que necesitas:',
    '',
    '1) Ver productos',
    '2) Que es BonuGift',
    '3) Envios',
    '4) Como comprar',
    '5) Hablar con una persona',
    '',
    'Tambien puedes escribir directamente lo que buscas, por ejemplo: *audifonos*'
  ].join('\n');
}

function textoBonuGift() {
  return [
    '*QUE ES BONUGIFT?*',
    'BonuGift es la tarjeta digital de regalo de bonu.com: le pones saldo y la usas AL PAGAR para pagar menos.',
    '',
    '*PAGA HASTA 20% MENOS CON TU BONUGIFT*',
    '- Tarjeta de $1,000: cubre del 15% al 20% del precio en mas de 100 productos.',
    '- Tarjeta de $2,000: cubre hasta 25% en productos seleccionados.',
    '',
    'Importante: el saldo de la tarjeta cubre *una parte* del precio, no todo. Es un descuento grande al pagar.',
    '',
    'Buscalos con la insignia de regalo en: ' + LINK_TIENDA,
    '',
    'Escribe *menu* para ver las opciones.'
  ].join('\n');
}

function textoEnvios() {
  return [
    '*ENVIOS*',
    '- Envio a todo Mexico: ' + dinero(ENVIO_FIJO) + ' MXN.',
    '- *ENVIO GRATIS* en compras de ' + dinero(ENVIO_GRATIS_DESDE) + ' o mas.',
    '- Muchos productos ya incluyen envio gratis (veras "ENVIO GRATIS" en su ficha).',
    '- Tiempo de entrega: de *1 a 3 semanas* (tu pedido viaja directo del almacen a tu casa).',
    '',
    'Escribe *menu* para ver las opciones.'
  ].join('\n');
}

function textoComoComprar() {
  return [
    '*COMO COMPRAR EN BONU.COM*',
    '1) Entra a ' + LINK_TIENDA + ' y elige tu producto.',
    '2) Si tienes BonuGift, aplicalo al pagar y *paga hasta 20% menos*.',
    '3) Paga en linea con tarjeta o el metodo que prefieras.',
    '4) Recibes tu pedido en 1 a 3 semanas. Envio GRATIS en compras de ' + dinero(ENVIO_GRATIS_DESDE) + '+.',
    '',
    'Si dudas en alg producto, escribeme su nombre aqui y te paso precio y detalles.',
    '',
    'Escribe *menu* para ver las opciones.'
  ].join('\n');
}

/* --------------------------- estado del agente ------------------------------ */
const ESTADO = {
  socket: null,
  conectado: false,
  conectando: false,
  qrActual: null,
  codigoVinculacion: null,
  usuario: null,
  recibidos: 0,
  respondidos: 0,
  reinicios: 0,
  intentosPairing: 0,
  chatsVistos: new Set(),
  idsVistos: new Set(),
  paginacion: new Map(), // jid -> offset
  versionBaileys: '',
  firestore: null,
  sesion: null,
  iniciadoEn: new Date().toISOString(),
  ultimoMensajeEn: null,
  avisoHumanoEnviado: new Map() // jid -> timestamp (max 1 aviso cada 10 min)
};

let MONTADO = false;
let appAgente = null;

/* ------------------------------- conexion ----------------------------------- */
async function conectar() {
  if (ESTADO.conectando) return;
  ESTADO.conectando = true;
  try {
    await ESTADO.sesion.cargar();
    let version;
    try {
      const v = await fetchLatestBaileysVersion();
      if (v && v.version) version = v.version;
    } catch (e) { console.error('[AGENTE] version baileys por defecto'); }

    ESTADO.qrActual = null;
    ESTADO.codigoVinculacion = null;
    ESTADO.intentosPairing = 0;

    // blindaje: nunca entrar a makeWASocket sin creds validos
    if (!ESTADO.sesion.state.creds || typeof ESTADO.sesion.state.creds !== 'object') {
      console.error('[AGENTE] creds nulos detectados, regenerando sesion nueva');
      await ESTADO.sesion.borrar();
    }

    const sock = makeWASocket({
      version,
      auth: ESTADO.sesion.state,
      printQRInTerminal: false,
      browser: ['Bonu Agente', 'Chrome', '1.0.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      getMessage: async () => undefined
    });
    ESTADO.socket = sock;

    sock.ev.on('creds.update', ESTADO.sesion.state.saveCreds);

    sock.ev.on('connection.update', async (u) => {
      try {
        const { connection, lastDisconnect, qr } = u;
        if (qr) {
          ESTADO.qrActual = qr;
          const yaRegistrado = ESTADO.sesion.state.creds && ESTADO.sesion.state.creds.registered;
          if (!ESTADO.codigoVinculacion && !yaRegistrado && TELEFONO_VINCULAR && ESTADO.intentosPairing < 3) {
            ESTADO.intentosPairing += 1;
            // Mexico admite dos formatos: 52 + 10 digitos o 521 + 10 digitos.
            // Si uno falla, se prueba el otro automaticamente.
            const candidatos = [TELEFONO_VINCULAR];
            if (TELEFONO_VINCULAR.indexOf('52') === 0 && TELEFONO_VINCULAR.length === 12) candidatos.push('521' + TELEFONO_VINCULAR.slice(2));
            else if (TELEFONO_VINCULAR.indexOf('521') === 0 && TELEFONO_VINCULAR.length === 13) candidatos.push('52' + TELEFONO_VINCULAR.slice(3));
            for (const tel of candidatos) {
              try {
                if (typeof sock.requestPairingCode === 'function') {
                  const codigo = await sock.requestPairingCode(tel);
                  ESTADO.codigoVinculacion = String(codigo || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
                  if (ESTADO.codigoVinculacion) { console.log('[AGENTE] codigo de vinculacion generado para', tel); break; }
                }
              } catch (e) { console.error('[AGENTE] pairing code con', tel, ':', e.message); }
            }
          }
          console.log('[AGENTE] QR listo, esperando escaneo');
        }
        if (connection === 'open') {
          ESTADO.conectado = true;
          ESTADO.conectando = false;
          ESTADO.reinicios = 0;
          ESTADO.qrActual = null;
          ESTADO.codigoVinculacion = null;
          ESTADO.usuario = (sock.user && sock.user.id) || null;
          console.log('[AGENTE] CONECTADO como', ESTADO.usuario);
        } else if (connection === 'close') {
          ESTADO.conectado = false;
          ESTADO.conectando = false;
          ESTADO.socket = null;
          const codigo = lastDisconnect && lastDisconnect.error &&
            lastDisconnect.error.output && lastDisconnect.error.output.statusCode;
          console.log('[AGENTE] conexion cerrada, codigo:', codigo);
          if (codigo === DisconnectReason.loggedOut) {
            console.log('[AGENTE] sesion cerrada desde el telefono, borro sesion y genero QR nuevo');
            await ESTADO.sesion.borrar();
            ESTADO.usuario = null;
            setTimeout(() => conectar().catch(() => {}), 3000);
          } else {
            ESTADO.reinicios += 1;
            const espera = Math.min(60000, 5000 * ESTADO.reinicios);
            setTimeout(() => conectar().catch(() => {}), espera);
          }
        }
      } catch (e) { console.error('[AGENTE] connection.update:', e.message); }
    });

    sock.ev.on('messages.upsert', (m) => {
      try {
        if (m.type !== 'notify') return;
        (m.messages || []).forEach((msg) => procesarEntrante(msg).catch((e) =>
          console.error('[AGENTE] procesar mensaje:', e.message)));
      } catch (e) { console.error('[AGENTE] messages.upsert:', e.message); }
    });
  } catch (e) {
    ESTADO.conectando = false;
    console.error('[AGENTE] error al conectar:', e.message);
    ESTADO.reinicios += 1;
    setTimeout(() => conectar().catch(() => {}), 15000);
  }
}

function extraerTexto(msg) {
  const m = msg.message;
  if (!m) return '';
  if (m.ephemeralMessage && m.ephemeralMessage.message) {
    const interno = m.ephemeralMessage.message;
    return interno.conversation || (interno.extendedTextMessage && interno.extendedTextMessage.text) || '';
  }
  return (m.conversation ||
    (m.extendedTextMessage && m.extendedTextMessage.text) ||
    (m.imageMessage && m.imageMessage.caption) ||
    (m.videoMessage && m.videoMessage.caption) ||
    (m.buttonsResponseMessage && m.buttonsResponseMessage.selectedDisplayText) ||
    (m.listResponseMessage && m.listResponseMessage.title) || '');
}

async function responder(jid, texto) {
  const sock = ESTADO.socket;
  if (!sock) return;
  try { await sock.sendPresenceUpdate('composing', jid); } catch (e) {}
  await new Promise((r) => setTimeout(r, 700));
  await sock.sendMessage(jid, { text: texto });
  ESTADO.respondidos += 1;
}

async function procesarEntrante(msg) {
  if (!msg || !msg.message) return;
  if (msg.key && msg.key.fromMe) return;
  const jid = msg.key && msg.key.remoteJid;
  if (!jid) return;
  if (jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@broadcast')) return;
  const id = msg.key && msg.key.id;
  if (id) {
    if (ESTADO.idsVistos.has(id)) return;
    ESTADO.idsVistos.add(id);
    if (ESTADO.idsVistos.size > 800) ESTADO.idsVistos = new Set(Array.from(ESTADO.idsVistos).slice(-400));
  }

  ESTADO.recibidos += 1;
  ESTADO.chatsVistos.add(jid);
  ESTADO.ultimoMensajeEn = new Date().toISOString();

  const texto = extraerTexto(msg).trim();
  if (!texto) return;
  const t = normalizar(texto);

  // opciones numericas
  if (t === '1' || t === 'productos' || t === '1-mas' || t === 'mas' || t === 'ver mas' || t === 'vermos') {
    return responderProductos(jid, t);
  }
  if (t === '2') return responder(jid, textoBonuGift());
  if (t === '3') return responder(jid, textoEnvios());
  if (t === '4') return responder(jid, textoComoComprar());
  if (t === '5') return responderHumano(jid);

  if (/^(hola|holaa+|buenas|buenos dias|buenas tardes|buenas noches|hi|hello|hey|inicio|empezar|menu|menu\b.*)$/.test(t) ||
      t === 'menu' || t === 'menú' || t === 'start') {
    return responder(jid, textoMenu());
  }
  if (/gracias/.test(t)) {
    return responder(jid, 'Con gusto. Si necesitas algo mas, escribe *menu*. Que tengas buen dia.');
  }
  if (/^(agente|persona|humano|hablar con alguien|atencion|atencion humana|hablar con persona)$/.test(t)) {
    return responderHumano(jid);
  }
  if (/bonugift|bonu ?gift|tarjeta de regalo|descuento|saldo/.test(t)) {
    return responder(jid, textoBonuGift());
  }
  if (/envio|envios|entrega|cuanto tarda|cuando llega|shipping/.test(t)) {
    return responder(jid, textoEnvios());
  }
  if (/comprar|como compro|pago|pagar|pedido/.test(t)) {
    return responder(jid, textoComoComprar());
  }

  // busqueda libre en el catalogo
  return responderBusqueda(jid, texto);
}

async function responderProductos(jid, t) {
  let productos;
  try {
    productos = await leerCatalogo(false);
  } catch (e) {
    console.error('[AGENTE] catalogo:', e.message);
    return responder(jid, 'Perdon, ahora mismo no puedo consultar el catalogo. Intenta de nuevo en un minuto.');
  }
  let offset = 0;
  if (t === '1-mas' || t === 'mas' || t === 'ver mas' || t === 'vermos') {
    offset = ESTADO.paginacion.get(jid) || 0;
  } else {
    ESTADO.paginacion.set(jid, 0);
  }
  const regalo = productos.filter((p) => p.regalo);
  const lista = regalo.length ? regalo : productos;
  const bloque = lista.slice(offset, offset + 6);
  ESTADO.paginacion.set(jid, offset + 6);
  if (!bloque.length) {
    return responder(jid, 'Ya viste toda la coleccion. Escribe *menu* para volver al inicio o escribe el nombre de lo que buscas.');
  }
  const total = lista.length;
  const partes = ['*PRODUCTOS CON BONUGIFT* (paga hasta 20% menos)', ''];
  if (!offset) {
    partes.push('Coleccion BonuGift: ' + total + ' productos. Los primeros ' + bloque.length + ':', '');
  } else {
    partes.push('Mas productos (' + (offset + 1) + ' a ' + (offset + bloque.length) + ' de ' + total + '):', '');
  }
  bloque.forEach((p) => partes.push(lineaProducto(p), ''));
  partes.push('Escribe *1-mas* para ver mas, o el nombre de lo que buscas (ej. *audifonos*).');
  return responder(jid, partes.join('\n'));
}

async function responderBusqueda(jid, texto) {
  let productos;
  try {
    productos = await leerCatalogo(false);
  } catch (e) {
    console.error('[AGENTE] catalogo:', e.message);
    return responder(jid, 'Perdon, ahora mismo no puedo consultar el catalogo. Intenta de nuevo en un minuto.');
  }
  const resultados = buscarProductos(productos, texto).slice(0, 5);
  if (!resultados.length) {
    return responder(jid, [
      'No encontro coincidencias para "' + texto + '".',
      '',
      'Prueba con una palabra corta como: *audifonos*, *reloj*, *camara*, *bocina*, *lampara*.',
      'O escribe *1* para ver productos con BonuGift.',
      '',
      'Tambien puedes ver todo en: ' + LINK_TIENDA
    ].join('\n'));
  }
  const partes = ['*Esto encontre para ti* (' + resultados.length + (resultados.length === 1 ? ' producto):' : ' productos):'), ''];
  resultados.forEach((p) => partes.push(lineaProducto(p), ''));
  partes.push('Envio GRATIS en compras de ' + dinero(ENVIO_GRATIS_DESDE) + '+. Mira fotos y detalles en: ' + LINK_TIENDA);
  return responder(jid, partes.join('\n'));
}

async function responderHumano(jid) {
  const ahora = Date.now();
  const ultimo = ESTADO.avisoHumanoEnviado.get(jid) || 0;
  if (ahora - ultimo > 10 * 60 * 1000) {
    ESTADO.avisoHumanoEnviado.set(jid, ahora);
    callMeBot('Aviso de bonu.com: un cliente pide hablar con una persona. WhatsApp del cliente: ' + numeroBonito(jid));
  }
  return responder(jid, [
    'Listo, ya avise al equipo de bonu.',
    'Muy pronto una persona te escribira por aqui para ayudarte.',
    '',
    'Mientras tanto, escribe *menu* si quieres ver productos o precios.'
  ].join('\n'));
}

/* ------------------------------- rutas -------------------------------------- */
function paginaHTML(titulo, cuerpoHtml, refrescarSegundos) {
  const refresh = refrescarSegundos
    ? '<meta http-equiv="refresh" content="' + refrescarSegundos + '">'
    : '';
  return '<!doctype html><html lang="es"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' + refresh +
    '<title>' + titulo + '</title><style>' +
    'body{font-family:Arial,Helvetica,sans-serif;background:#0b141a;color:#111;margin:0;padding:24px;display:flex;justify-content:center}' +
    '.tarjeta{background:#fff;border-radius:16px;max-width:520px;width:100%;padding:28px;box-shadow:0 6px 24px rgba(0,0,0,.35)}' +
    'h1{font-size:20px;margin:0 0 12px;color:#128c7e}' +
    '.codigo{font-size:34px;font-weight:bold;letter-spacing:4px;text-align:center;background:#e7ffe7;border:2px dashed #128c7e;border-radius:10px;padding:12px;margin:14px 0}' +
    'img{display:block;margin:10px auto;max-width:280px;width:100%}' +
    'ol{padding-left:20px;line-height:1.6;font-size:15px}' +
    '.nota{background:#fff8e1;border-radius:8px;padding:10px;font-size:14px;margin-top:12px}' +
    '.ok{color:#128c7e;font-weight:bold}' + '.mal{color:#c62828;font-weight:bold}' +
    '</style></head><body><div class="tarjeta">' + cuerpoHtml + '</div></body></html>';
}

function paginaEstadoHTML() {
  const estado = ESTADO.conectado
    ? '<p class="ok">El agente YA ESTA CONECTADO al WhatsApp del 322.</p>' +
      '<p>Ya no necesitas escanear nada. Mandale "hola" al 322 desde otro telefono para probarlo.</p>'
    : '<p class="mal">El agente aun NO esta conectado.</p>';
  return paginaHTML('bonu - estado del agente', '<h1>Agente WhatsApp bonu</h1>' + estado +
    '<p><small>Version ' + VERSION_AGENTE + ' · ' + new Date().toISOString() + '</small></p>', ESTADO.conectado ? 0 : 8);
}

async function paginaQRHTML() {
  let cuerpo = '<h1>Vincular WhatsApp del 322</h1>';
  if (ESTADO.conectado) return paginaEstadoHTML();
  if (!ESTADO.qrActual) {
    cuerpo += '<p class="mal">Generando QR... espera unos segundos.</p><p>Esta pagina se actualiza sola.</p>';
    return paginaHTML('bonu - generando QR', cuerpo, 6);
  }
  const dataUrl = await QRCode.toDataURL(ESTADO.qrActual, { margin: 1, width: 280 });
  cuerpo += '<p><b>Metodo A - con otro celular o computadora:</b></p><ol>' +
    '<li>Abre WhatsApp en el telefono del 322.</li>' +
    '<li>Ajustes &gt; <b>Dispositivos vinculados</b> &gt; <b>Vincular dispositivo</b>.</li>' +
    '<li>Apunta la camara a este QR:</li></ol>' +
    '<img alt="QR" src="' + dataUrl + '">';
  if (ESTADO.codigoVinculacion) {
    const conGuion = ESTADO.codigoVinculacion.match(/.{1,4}/g).join('-');
    cuerpo += '<p><b>Metodo B - solo con el telefono del 322 (sin camara):</b></p><ol>' +
      '<li>WhatsApp &gt; Ajustes &gt; <b>Dispositivos vinculados</b> &gt; <b>Vincular dispositivo</b>.</li>' +
      '<li>Abajo toca <b>"Vincular con el numero de telefono"</b> en lugar del QR.</li>' +
      '<li>Teclea este codigo:</li></ol>' +
      '<div class="codigo">' + conGuion + '</div>' +
      '<p class="nota">Si el codigo no lo acepta, espera a que expire y recarga esta pagina para uno nuevo.</p>';
  } else {
    cuerpo += '<p class="nota">El codigo de vinculacion se genera en unos segundos. Recarga la pagina si no aparece.</p>';
  }
  cuerpo += '<p><small>El QR se renueva cada ~1 minuto. Si expira, recarga.</small></p>';
  return paginaHTML('bonu - vincular WhatsApp', cuerpo, 0);
}

function checarClave(req, res) {
  const k = String(req.query.k || '');
  if (k !== clave()) {
    res.status(403).json({ error: 'clave incorrecta' });
    return false;
  }
  return true;
}

function registrarRutas(app) {
  app.get('/agente-estado', (req, res) => {
    if (!checarClave(req, res)) return;
    const usuario = ESTADO.usuario ? ESTADO.usuario.split('@')[0].slice(-4) : null;
    res.json({
      ok: true,
      agente: 'BONU',
      version: VERSION_AGENTE,
      activo: true,
      conectado: ESTADO.conectado,
      numero: usuario ? '***' + usuario : null,
      recibidos: ESTADO.recibidos,
      respondidos: ESTADO.respondidos,
      chats: ESTADO.chatsVistos.size,
      reinicios: ESTADO.reinicios,
      qrListo: !!ESTADO.qrActual,
      codigoVinculacion: ESTADO.conectado ? null : (ESTADO.codigoVinculacion || null),
      sesionRecuperada: ESTADO.sesion.recuperada(),
      iniciadoEn: ESTADO.iniciadoEn,
      ultimoMensajeEn: ESTADO.ultimoMensajeEn,
      hora: new Date().toISOString()
    });
  });

  app.get('/agente-qr', async (req, res) => {
    if (!checarClave(req, res)) return;
    try {
      if (String(req.query.fmt || '') === 'png') {
        if (!ESTADO.qrActual) { res.status(404).json({ error: 'sin QR todavia' }); return; }
        const png = await QRCode.toBuffer(ESTADO.qrActual, { margin: 1, width: 320 });
        res.type('png').send(png);
        return;
      }
      res.type('html').send(await paginaQRHTML());
    } catch (e) {
      console.error('[AGENTE] /agente-qr:', e.message);
      res.status(500).json({ error: 'error generando QR' });
    }
  });

  app.get('/agente-reset', async (req, res) => {
    if (!checarClave(req, res)) return;
    if (String(req.query.si || '') !== '1') {
      res.type('html').send(paginaHTML('bonu - reset',
        '<h1>Borrar sesion del agente</h1><p>Esto desvincula el WhatsApp y genera un QR nuevo.</p>' +
        '<p>Para confirmar abre: <code>/agente-reset?k=TUCLAVE&si=1</code></p>', 0));
      return;
    }
    try {
      if (ESTADO.socket) { try { ESTADO.socket.end(undefined); } catch (e) {} }
      await ESTADO.sesion.borrar();
      ESTADO.conectado = false;
      ESTADO.usuario = null;
      ESTADO.qrActual = null;
      ESTADO.codigoVinculacion = null;
      setTimeout(() => conectar().catch(() => {}), 2000);
      res.type('html').send(paginaHTML('bonu - reset',
        '<h1>Sesion borrada</h1><p>En unos segundos habra QR nuevo en /agente-qr</p>', 6));
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
}

/* --------------------------- arranque del modulo ---------------------------- */
function obtenerFirestore() {
  try {
    const admin = require('firebase-admin');
    if (admin.apps && admin.apps.length) return admin.app().firestore();
    console.error('[AGENTE] firebase-admin esta instalado pero sin inicializar; sesion solo local');
    return null;
  } catch (e) {
    console.error('[AGENTE] firebase-admin no disponible; sesion solo local');
    return null;
  }
}

function iniciarAgente() {
  if (ESTADO.sesion) return;
  ESTADO.firestore = obtenerFirestore();
  ESTADO.sesion = crearEstadoSesion(ESTADO.firestore);
  console.log('[AGENTE WHATSAPP BONU 2026-11-30] iniciando, version', VERSION_AGENTE);
  conectar().catch((e) => console.error('[AGENTE] arranque:', e.message));
}

// App Express propio del agente (se usa si el backend no le pasa el suyo)
function crearAppAgente() {
  if (appAgente) return appAgente;
  appAgente = express();
  appAgente.disable('x-powered-by');
  appAgente.get('/', (req, res) => res.json({ agente: 'BONU', version: VERSION_AGENTE }));
  registrarRutas(appAgente);
  iniciarAgente();
  return appAgente;
}

/* ------------------- integracion flexible (a prueba de todo) -----------------
   El modulo se puede llamar de cualquier forma y siempre funciona:
     require('./agente-bonu.js')(app)              -> monta rutas en ese app
     require('./agente-bonu.js').montarAgente(app) -> igual
     require('./agente-bonu.js').iniciar()         -> modo automatico
     require('./agente-bonu.js').router            -> router de express
   Y ademas arma una "red de seguridad": intercepta las rutas /agente-*
   a nivel HTTP, asi funcionan aunque el bloque del index.js las llame
   distinto o haya un 404 general registrado antes. */
let HOOK_HTTP_ARMADO = false;

function esExpress(app) {
  return !!(app && typeof app === 'function' && typeof app.get === 'function' && typeof app.use === 'function');
}

function interceptarServidor(server) {
  if (!server || server.__agenteBonu) return server;
  server.__agenteBonu = true;
  const oyentes = server.listeners('request').slice();
  if (!oyentes.length) return server;
  server.removeAllListeners('request');
  server.addListener('request', function (req, res) {
    if (req && req.url && String(req.url).indexOf('/agente-') === 0) {
      try { return crearAppAgente()(req, res); }
      catch (e) {
        console.error('[AGENTE] error en ruta:', e.message);
        try { res.statusCode = 500; res.setHeader('content-type', 'application/json'); res.end('{"error":"agente"}'); } catch (e2) {}
        return;
      }
    }
    return oyentes[0].apply(server, arguments);
  });
  return server;
}

function armarHookHttp() {
  if (HOOK_HTTP_ARMADO) return;
  HOOK_HTTP_ARMADO = true;
  try {
    const http = require('http');

    // 1) Red de seguridad para servidores que YA estan andando (aunque el
    //    index.js haya hecho listen() antes de cargar el agente): se intercepta
    //    el "emit" del servidor HTTP y las rutas /agente-* las atiende el agente.
    const emitOriginal = http.Server.prototype.emit;
    http.Server.prototype.emit = function (evento) {
      if (evento === 'request' && arguments[1] && arguments[1].url &&
          String(arguments[1].url).indexOf('/agente-') === 0) {
        try {
          crearAppAgente()(arguments[1], arguments[2]);
        } catch (e) {
          console.error('[AGENTE] error en ruta:', e.message);
          try {
            arguments[2].statusCode = 500;
            arguments[2].setHeader('content-type', 'application/json');
            arguments[2].end('{"error":"agente"}');
          } catch (e2) {}
        }
        return true;
      }
      return emitOriginal.apply(this, arguments);
    };

    // 2) Red de seguridad para servidores creados despues de cargar el agente.
    const createServerOriginal = http.createServer;
    http.createServer = function () {
      const server = createServerOriginal.apply(this, arguments);
      return interceptarServidor(server);
    };
    const listenOriginal = http.Server.prototype.listen;
    http.Server.prototype.listen = function () {
      const server = this;
      if (!server.__agenteBonu) interceptarServidor(server);
      return listenOriginal.apply(this, arguments);
    };
    console.log('[AGENTE] red de seguridad HTTP armada (rutas /agente-* siempre disponibles)');
  } catch (e) { console.error('[AGENTE] no pude armar el hook HTTP:', e.message); }
}

function montarEnApp(app) {
  if (esExpress(app)) {
    registrarRutas(app);
    iniciarAgente();
    MONTADO = true;
    return true;
  }
  return false;
}

// El modulo ES una funcion: cubre todas las formas de llamada
function agenteBonu(app) {
  if (montarEnApp(app)) return app;
  armarHookHttp();
  iniciarAgente();
  MONTADO = true;
  return agenteBonu;
}
agenteBonu.montarAgente = function (app) { return agenteBonu(app); };
agenteBonu.montar = agenteBonu.montarAgente;
agenteBonu.iniciar = function (app) { return agenteBonu(app); };
agenteBonu.activar = agenteBonu.iniciar;
agenteBonu.registrarRutas = function (app) { return agenteBonu(app); };
agenteBonu.crearAppAgente = crearAppAgente;
agenteBonu.crearApp = crearAppAgente;
Object.defineProperty(agenteBonu, 'router', {
  get: function () {
    if (!appAgente) crearAppAgente();
    return appAgente;
  }
});
agenteBonu.estado = ESTADO;

// Red de seguridad permanente: en cuanto el archivo se carga, las rutas
// /agente-* quedan disponibles aunque nadie llame al modulo.
armarHookHttp();
iniciarAgente();

module.exports = agenteBonu;
