// ============================================================
// CONSULTA DE CUIT — datos fiscales del padrón de ARCA vía Cuitalizer
// (https://cuitalizer.com.ar). No hace falta certificado de ARCA.
// ============================================================
//
// CONFIGURACIÓN (Apps Script → Configuración del proyecto →
// Propiedades de la secuencia de comandos):
//   CUITALIZER_API_KEY   la API key de tu cuenta de Cuitalizer (empieza con "ctlz_")
//
// La API key NUNCA va al repositorio: solo en las propiedades del script.
//
// Consumo de créditos (plan gratis: 15 por mes, no se acumulan):
//   - Proveedores: 1 crédito por CUIT (razón social + condición IVA, del padrón de ARCA).
//   - Clientes: 2 créditos (además trae el domicilio fiscal, consultado en línea a ARCA).
//   - Si el CUIT no figura en el padrón masivo, se consulta en línea a ARCA (1 crédito más).
//   - Las consultas con error no se cobran. Cada CUIT consultado queda guardado 6 horas
//     en el servidor, así que repetir la búsqueda no gasta créditos.
//
// Para probar desde el editor: ejecutar cuitDiagnostico() y mirar el registro de ejecución.
// ============================================================

var CUITALIZER_URL = 'https://api.cuitalizer.com.ar/api/v1';

// ------------------------------------------------------------
// API pública (router: doGet action=consultarCuit&cuit=...&domicilio=1)
// ------------------------------------------------------------
function consultarCuitArca(cuit, conDomicilio) {
  var c = String(cuit || '').replace(/\D/g, '');
  if (c.length !== 11) return { ok: false, msg: 'El CUIT tiene que tener 11 dígitos' };
  if (!_cuitValido(c)) return { ok: false, msg: 'El CUIT no es válido: revisá el dígito verificador' };

  var key = String(PropertiesService.getScriptProperties().getProperty('CUITALIZER_API_KEY') || '').trim();
  if (!key) return { ok: false, sinConfigurar: true, msg: 'La consulta de CUIT todavía no está configurada (falta la API key de Cuitalizer en las propiedades del script)' };

  var cache = CacheService.getScriptCache();
  var claveCache = 'cuit_' + (conDomicilio ? 'd_' : '') + c;
  var enCache = cache.get(claveCache);
  if (enCache) { try { return JSON.parse(enCache); } catch (e) {} }

  var res = { ok: true, cuit: _cuitFormato(c), nombre: '', tipoPersona: '', estadoClave: '', condicionIva: '', condicionIvaArca: '', domicilio: '', aviso: '' };

  // 1) Padrón de ARCA (RG 1817): razón social + condición IVA. 1 crédito.
  var padron = _cuitalizer(key, 'GET', '/taxpayers/' + c);
  if (padron.ok) {
    var d = padron.data.data || padron.data;
    res.nombre = String(d.denomination || d.razonSocial || '').trim();
    res.tipoPersona = String(d.personType || '').trim();
    res.estadoClave = String(d.status || '').trim();
    res.condicionIvaArca = String(d.condicionIva || '').trim();
    res.condicionIva = _cuitMapearIva(d.condicionIva, d.impuestos);
  } else if (padron.status !== 404) {
    return { ok: false, msg: padron.msg };
  }

  // 2) Consulta en línea a ARCA: domicilio (clientes) o nombre si no estaba en el padrón. 1 crédito.
  if (conDomicilio || !res.nombre) {
    var cons = _cuitalizer(key, 'POST', '/contribuyente/consultar', { cuit: c });
    if (cons.ok) {
      var x = cons.data.data || cons.data;
      if (!res.nombre) res.nombre = String(x.razonSocial || '').trim();
      if (!res.tipoPersona) res.tipoPersona = String(x.tipoPersona || '').trim();
      if (!res.estadoClave) res.estadoClave = String(x.estadoClave || '').trim();
      res.domicilio = _cuitDomicilio(x);
      var errs = (x.erroresAfip || []).map(function(e) { return typeof e === 'string' ? e : (e && (e.mensaje || e.error || e.detail)) || ''; }).filter(Boolean);
      if (errs.length) res.aviso = errs.join(' · ');
    } else if (!res.nombre) {
      return { ok: false, msg: cons.status === 400 ? 'ARCA no tiene registrado el CUIT ' + _cuitFormato(c) : cons.msg };
    }
  }

  if (!res.nombre) return { ok: false, msg: 'ARCA no devolvió datos para el CUIT ' + _cuitFormato(c) };
  if (res.estadoClave && !/^ACTIV/i.test(res.estadoClave)) {
    res.aviso = (res.aviso ? res.aviso + ' · ' : '') + 'La CUIT figura ' + res.estadoClave.toUpperCase() + ' en ARCA';
  }
  if (res.condicionIvaArca && !res.condicionIva) {
    res.aviso = (res.aviso ? res.aviso + ' · ' : '') + 'Condición IVA en ARCA: ' + res.condicionIvaArca;
  }
  try { cache.put(claveCache, JSON.stringify(res), 21600); } catch (e) {} // 6 horas
  return res;
}

// Para correr desde el editor: verifica la API key con una consulta de prueba (gasta 1 crédito).
function cuitDiagnostico() {
  var key = PropertiesService.getScriptProperties().getProperty('CUITALIZER_API_KEY');
  if (!key) { Logger.log('❌ Falta la propiedad CUITALIZER_API_KEY'); return; }
  Logger.log('API key cargada: ' + String(key).slice(0, 9) + '…');
  CacheService.getScriptCache().remove('cuit_30500010912');
  Logger.log('Consulta de prueba (YPF, 30-50001091-2): ' + JSON.stringify(consultarCuitArca('30500010912')));
}

// ------------------------------------------------------------
// Llamada HTTP a Cuitalizer
// ------------------------------------------------------------
function _cuitalizer(key, metodo, ruta, cuerpo) {
  var opciones = { method: metodo.toLowerCase(), headers: { 'X-API-Key': key, 'Accept': 'application/json' }, muteHttpExceptions: true };
  if (cuerpo) { opciones.contentType = 'application/json'; opciones.payload = JSON.stringify(cuerpo); }
  var resp;
  try { resp = UrlFetchApp.fetch(CUITALIZER_URL + ruta, opciones); }
  catch (e) { return { ok: false, status: 0, msg: 'No se pudo conectar con el servicio de consulta de CUIT: ' + e.message }; }
  var status = resp.getResponseCode(), json = null;
  try { json = JSON.parse(resp.getContentText('UTF-8')); } catch (e) {}
  if (status >= 200 && status < 300 && json && json.success !== false) return { ok: true, status: status, data: json };
  var detalle = json ? (json.detail || json.title || json.error || json.message || '') : '';
  var msgs = {
    401: 'La API key de Cuitalizer no es válida o fue revocada',
    402: 'Se terminaron los créditos del mes en Cuitalizer: cargá el nombre a mano o esperá al mes que viene',
    429: 'Demasiadas consultas seguidas: probá de nuevo en un minuto'
  };
  return { ok: false, status: status, msg: msgs[status] || (detalle ? String(detalle) : 'Error del servicio de consulta de CUIT (HTTP ' + status + ')') };
}

// ------------------------------------------------------------
// Ayudas
// ------------------------------------------------------------
// Lleva la condición IVA de ARCA a las opciones del sistema
function _cuitMapearIva(texto, impuestos) {
  var t = String(texto || '').toUpperCase();
  if (/MONOTRIB/.test(t)) return 'Monotributo';
  if (/EXENT/.test(t)) return 'Exento';
  if (/INSCRIPT/.test(t) && !/NO INSCRIPT/.test(t)) return 'Responsable Inscripto';
  if (/CONSUMIDOR/.test(t)) return 'Consumidor Final';
  // Respaldo con los códigos del padrón (AC = activo, EX = exento, NI = no inscripto)
  var imp = impuestos || {};
  var mono = String(imp.monotributo || '').toUpperCase();
  var iva = String(imp.iva || '').toUpperCase();
  if (mono && mono !== 'NI' && mono !== 'N' && mono !== '0') return 'Monotributo';
  if (iva === 'AC' || iva === 'S') return 'Responsable Inscripto';
  if (iva === 'EX') return 'Exento';
  return '';
}

function _cuitDomicilio(x) {
  var doms = x.domicilios || [];
  var fiscal = doms.filter(function(d) { return /FISCAL/i.test(d.tipoDomicilio || ''); })[0];
  if (fiscal) {
    var dir = fiscal.direccion || [fiscal.calle, fiscal.numero].filter(Boolean).join(' ');
    return [dir, [fiscal.codigoPostal, fiscal.localidad].filter(Boolean).join(' '), fiscal.provincia].filter(Boolean).join(', ');
  }
  var calle = [x.domicilioCalle, x.domicilioNumero].filter(Boolean).join(' ');
  return [calle, [x.domicilioCp, x.domicilioLocalidad].filter(Boolean).join(' '), x.domicilioProvincia].filter(Boolean).join(', ');
}

function _cuitValido(c) {
  c = String(c || '').replace(/\D/g, '');
  if (c.length !== 11) return false;
  var pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2], suma = 0;
  for (var i = 0; i < 10; i++) suma += parseInt(c.charAt(i), 10) * pesos[i];
  var dv = 11 - (suma % 11);
  if (dv === 11) dv = 0;
  if (dv === 10) return false;
  return dv === parseInt(c.charAt(10), 10);
}

function _cuitFormato(c) {
  c = String(c || '').replace(/\D/g, '');
  return c.length === 11 ? c.substr(0, 2) + '-' + c.substr(2, 8) + '-' + c.substr(10) : c;
}
