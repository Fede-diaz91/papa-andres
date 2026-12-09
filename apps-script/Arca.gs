// ============================================================
// ARCA — Consulta de padrón por CUIT
// Trae razón social, condición frente al IVA y domicilio fiscal
// desde los web services oficiales de ARCA (WSAA + Constancia de
// Inscripción, con Padrón A13 como respaldo).
// ============================================================
//
// CONFIGURACIÓN (Apps Script → Configuración del proyecto →
// Propiedades de la secuencia de comandos):
//   ARCA_CUIT     CUIT del titular del certificado, sin guiones
//   ARCA_CERT     certificado .crt emitido por ARCA (PEM; se puede pegar con o sin saltos de línea)
//   ARCA_KEY      clave privada .key sin contraseña (PEM: "BEGIN PRIVATE KEY" o "BEGIN RSA PRIVATE KEY")
//   ARCA_ENTORNO  produccion (por defecto) u homologacion
//
// El certificado y la clave NUNCA van al repositorio: solo en las propiedades del script.
//
// En ARCA, el certificado tiene que estar asociado (Administrador de Relaciones de Clave Fiscal)
// al servicio "ws_sr_constancia_inscripcion" y, opcionalmente, a "ws_sr_padron_a13".
//
// Para probar desde el editor: ejecutar arcaDiagnostico() y mirar el registro de ejecución.
// ============================================================

var ARCA_URLS = {
  produccion: {
    wsaa: 'https://wsaa.afip.gov.ar/ws/services/LoginCms',
    a5:   'https://aws.arca.gob.ar/sr-padron/webservices/personaServiceA5',
    a13:  'https://aws.afip.gov.ar/sr-padron/webservices/personaServiceA13'
  },
  homologacion: {
    wsaa: 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms',
    a5:   'https://awshomo.arca.gob.ar/sr-padron/webservices/personaServiceA5',
    a13:  'https://awshomo.afip.gov.ar/sr-padron/webservices/personaServiceA13'
  }
};
var ARCA_SERVICIO_A5  = 'ws_sr_constancia_inscripcion';
var ARCA_SERVICIO_A13 = 'ws_sr_padron_a13';

// ------------------------------------------------------------
// API pública (router: doGet action=consultarCuit&cuit=...)
// ------------------------------------------------------------
function consultarCuitArca(cuit) {
  var c = String(cuit || '').replace(/\D/g, '');
  if (c.length !== 11) return { ok: false, msg: 'El CUIT tiene que tener 11 dígitos' };
  if (!_arcaCuitValido(c)) return { ok: false, msg: 'El CUIT no es válido: revisá el dígito verificador' };

  var cfg = _arcaConfig();
  if (cfg.error) return { ok: false, sinConfigurar: true, msg: cfg.error };

  var cache = CacheService.getScriptCache();
  var claveCache = 'arca_cuit_' + cfg.entorno + '_' + c;
  var enCache = cache.get(claveCache);
  if (enCache) { try { return JSON.parse(enCache); } catch (e) {} }

  var res = null, errA5 = '', errA13 = '';
  try { res = _arcaConstancia(cfg, c); } catch (e) { errA5 = e.message; }

  // Respaldo: A13 trae los datos básicos aunque la persona no tenga impuestos activos
  if (!res || !res.nombre) {
    try {
      var r13 = _arcaA13(cfg, c);
      if (r13 && r13.nombre) {
        if (res) { r13.condicionIva = res.condicionIva || r13.condicionIva; r13.aviso = res.aviso || r13.aviso; }
        res = r13;
      }
    } catch (e) { errA13 = e.message; }
  }

  if (!res || !res.nombre) {
    var msg = (res && res.aviso) || errA5 || errA13 || 'ARCA no devolvió datos para ese CUIT';
    if (/no existe|inexistente/i.test(msg)) msg = 'ARCA no tiene registrado el CUIT ' + _arcaFormatoCuit(c);
    return { ok: false, msg: msg };
  }

  res.ok = true;
  res.cuit = _arcaFormatoCuit(c);
  try { cache.put(claveCache, JSON.stringify(res), 21600); } catch (e) {} // 6 horas
  return res;
}

// Para correr desde el editor: verifica configuración, ticket de acceso y una consulta de prueba.
function arcaDiagnostico() {
  var cfg = _arcaConfig();
  if (cfg.error) { Logger.log('❌ ' + cfg.error); return; }
  Logger.log('Entorno: ' + cfg.entorno + ' · CUIT representado: ' + cfg.cuit);
  try {
    var cert = _arcaLeerCertificado(cfg.certDer);
    Logger.log('✔ Certificado leído (n° de serie ' + _arcaHex(cert.serialValor) + ')');
    var clave = _arcaLeerClave(cfg.keyDer);
    Logger.log('✔ Clave privada leída (' + (clave.n.length * 8) + ' bits)');
    Logger.log('Firma con atributos (BigInt disponible): ' + (typeof BigInt === 'function' ? 'sí' : 'no, se usa firma simple'));
  } catch (e) { Logger.log('❌ ' + e.message); return; }
  try {
    _arcaTicket(cfg, ARCA_SERVICIO_A5);
    Logger.log('✔ Ticket de acceso para ' + ARCA_SERVICIO_A5 + ' OK');
  } catch (e) { Logger.log('❌ WSAA (' + ARCA_SERVICIO_A5 + '): ' + e.message); }
  try {
    _arcaTicket(cfg, ARCA_SERVICIO_A13);
    Logger.log('✔ Ticket de acceso para ' + ARCA_SERVICIO_A13 + ' OK');
  } catch (e) { Logger.log('ℹ WSAA (' + ARCA_SERVICIO_A13 + ', opcional): ' + e.message); }
  CacheService.getScriptCache().remove('arca_cuit_' + cfg.entorno + '_' + cfg.cuit);
  Logger.log('Consulta de prueba (tu propio CUIT): ' + JSON.stringify(consultarCuitArca(cfg.cuit)));
}

// Borra los tickets guardados (por ejemplo, después de cambiar el certificado).
function arcaBorrarTickets() {
  var props = PropertiesService.getScriptProperties();
  Object.keys(props.getProperties()).forEach(function(k) { if (k.indexOf('ARCA_TA_') === 0) props.deleteProperty(k); });
  Logger.log('Tickets de acceso borrados');
}

// ------------------------------------------------------------
// Configuración
// ------------------------------------------------------------
function _arcaConfig() {
  var p = PropertiesService.getScriptProperties();
  var cuit = String(p.getProperty('ARCA_CUIT') || '').replace(/\D/g, '');
  var cert = p.getProperty('ARCA_CERT') || '';
  var key  = p.getProperty('ARCA_KEY') || '';
  var ent  = String(p.getProperty('ARCA_ENTORNO') || 'produccion').toLowerCase().indexOf('homo') === 0 ? 'homologacion' : 'produccion';
  if (!cuit || !cert || !key) return { error: 'La consulta a ARCA todavía no está configurada (faltan el CUIT, el certificado o la clave en las propiedades del script)' };
  if (!_arcaCuitValido(cuit)) return { error: 'El CUIT configurado en ARCA_CUIT no es válido' };
  if (/ENCRYPTED/.test(key)) return { error: 'La clave privada tiene contraseña: hay que cargarla sin contraseña' };
  var certDer, keyDer;
  try { certDer = _arcaPemABytes(cert); keyDer = _arcaPemABytes(key); }
  catch (e) { return { error: 'No se pudo leer el certificado o la clave: ' + e.message }; }
  return { cuit: cuit, entorno: ent, urls: ARCA_URLS[ent], certDer: certDer, keyDer: keyDer };
}

function _arcaCuitValido(c) {
  c = String(c || '').replace(/\D/g, '');
  if (c.length !== 11) return false;
  var pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2], suma = 0;
  for (var i = 0; i < 10; i++) suma += parseInt(c.charAt(i), 10) * pesos[i];
  var dv = 11 - (suma % 11);
  if (dv === 11) dv = 0;
  if (dv === 10) return false;
  return dv === parseInt(c.charAt(10), 10);
}

function _arcaFormatoCuit(c) {
  c = String(c || '').replace(/\D/g, '');
  return c.length === 11 ? c.substr(0, 2) + '-' + c.substr(2, 8) + '-' + c.substr(10) : c;
}

// ------------------------------------------------------------
// WSAA: ticket de acceso (token + sign), guardado ~12 h
// ------------------------------------------------------------
function _arcaTicket(cfg, servicio) {
  var props = PropertiesService.getScriptProperties();
  var clave = 'ARCA_TA_' + cfg.entorno + '_' + servicio;
  var leer = function() {
    try {
      var ta = JSON.parse(props.getProperty(clave) || 'null');
      if (ta && ta.cuit === cfg.cuit && ta.vence - Date.now() > 10 * 60 * 1000) return ta;
    } catch (e) {}
    return null;
  };
  var ta = leer();
  if (ta) return ta;

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    ta = leer(); // otro pedido pudo haberlo renovado mientras esperábamos
    if (ta) return ta;

    var cacheErr = CacheService.getScriptCache();
    var claveErr = 'arca_err_' + cfg.entorno + '_' + servicio;
    var errPrevio = cacheErr.get(claveErr);
    if (errPrevio) throw new Error(errPrevio);

    var tra = _arcaTRA(servicio);
    var cms = _arcaFirmarCMS(tra, cfg.certDer, cfg.keyDer);
    var body = '<wsaa:loginCms><wsaa:in0>' + cms + '</wsaa:in0></wsaa:loginCms>';
    var raiz;
    try {
      raiz = _arcaSoap(cfg.urls.wsaa, 'xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov"', body);
    } catch (e) {
      var m = e.message;
      var deConfiguracion = /coe\.|cms\.|ns1:|alreadyAuthenticated|notAuthorized|no autorizado|certificado|ya posee un TA/i.test(m);
      if (/alreadyAuthenticated|ya posee un TA/i.test(m)) {
        m = 'ARCA ya emitió un ticket que no quedó guardado; hay que esperar a que venza (hasta 12 horas) y volver a probar';
      } else if (/notAuthorized|no autorizado|computador no autorizado/i.test(m)) {
        m = 'El certificado no está autorizado para el servicio ' + servicio + ' (asocialo en el Administrador de Relaciones)';
      } else if (/cms\.cert|certificado/i.test(m) && /expir|venc/i.test(m)) {
        m = 'El certificado está vencido: generá uno nuevo en ARCA';
      }
      // Si el error es de configuración, no reintenta contra WSAA en cada consulta (10 min);
      // los cortes momentáneos de ARCA no se guardan.
      if (deConfiguracion) { try { cacheErr.put(claveErr, m, 600); } catch (x) {} }
      throw new Error(m);
    }
    var ret = _arcaBuscar(raiz, 'loginCmsReturn');
    if (!ret) throw new Error('WSAA no devolvió el ticket de acceso');
    var taXml = XmlService.parse(ret.getText()).getRootElement();
    var token = _arcaTexto(taXml, 'token'), sign = _arcaTexto(taXml, 'sign');
    var vence = new Date(_arcaTexto(taXml, 'expirationTime')).getTime();
    if (!token || !sign) throw new Error('WSAA devolvió un ticket incompleto');
    if (!vence || isNaN(vence)) vence = Date.now() + 11 * 3600 * 1000;
    ta = { token: token, sign: sign, vence: vence, cuit: cfg.cuit };
    props.setProperty(clave, JSON.stringify(ta));
    return ta;
  } finally {
    lock.releaseLock();
  }
}

function _arcaTRA(servicio) {
  var ahora = new Date();
  var fmt = function(d) {
    return Utilities.formatDate(d, 'America/Argentina/Buenos_Aires', "yyyy-MM-dd'T'HH:mm:ss") + '-03:00';
  };
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<loginTicketRequest version="1.0"><header>' +
    '<uniqueId>' + Math.floor(ahora.getTime() / 1000) + '</uniqueId>' +
    '<generationTime>' + fmt(new Date(ahora.getTime() - 10 * 60 * 1000)) + '</generationTime>' +
    '<expirationTime>' + fmt(new Date(ahora.getTime() + 10 * 60 * 1000)) + '</expirationTime>' +
    '</header><service>' + servicio + '</service></loginTicketRequest>';
}

// ------------------------------------------------------------
// Padrón: Constancia de Inscripción (ex A5)
// ------------------------------------------------------------
function _arcaConstancia(cfg, cuit) {
  var ta = _arcaTicket(cfg, ARCA_SERVICIO_A5);
  var body = '<a5:getPersona_v2>' +
    '<token>' + _arcaEsc(ta.token) + '</token><sign>' + _arcaEsc(ta.sign) + '</sign>' +
    '<cuitRepresentada>' + cfg.cuit + '</cuitRepresentada><idPersona>' + cuit + '</idPersona>' +
    '</a5:getPersona_v2>';
  var raiz = _arcaSoap(cfg.urls.a5, 'xmlns:a5="http://a5.soap.ws.server.puc.sr/"', body);
  return _arcaParsearConstancia(raiz);
}

function _arcaParsearConstancia(raiz) {
  var pr = _arcaBuscar(raiz, 'personaReturn');
  if (!pr) throw new Error('ARCA respondió sin datos de la persona');
  var dg = _arcaHijo(pr, 'datosGenerales');
  var ec = _arcaHijo(pr, 'errorConstancia');
  var fuente = dg || ec;
  var res = { fuente: 'constancia', nombre: '', tipoPersona: '', estadoClave: '', condicionIva: '', domicilio: '', aviso: '' };

  if (fuente) {
    var rs = _arcaTexto(fuente, 'razonSocial', true);
    var ap = _arcaTexto(fuente, 'apellido', true), no = _arcaTexto(fuente, 'nombre', true);
    res.nombre = rs || [ap, no].filter(function(x) { return x; }).join(' ');
    res.tipoPersona = _arcaTexto(fuente, 'tipoPersona', true);
    res.estadoClave = _arcaTexto(fuente, 'estadoClave', true);
  }
  if (dg) {
    var dom = _arcaHijo(dg, 'domicilioFiscal');
    if (dom) res.domicilio = _arcaArmarDomicilio(dom);
  }
  if (ec) {
    var errores = _arcaHijos(ec, 'error').map(function(e) { return e.getText(); }).filter(function(x) { return x; });
    if (errores.length) res.aviso = errores.join(' · ');
  }

  // Condición frente al IVA
  if (_arcaHijo(pr, 'datosMonotributo')) {
    res.condicionIva = 'Monotributo';
  } else {
    var rg = _arcaHijo(pr, 'datosRegimenGeneral');
    if (rg) {
      var ids = _arcaHijos(rg, 'impuesto').map(function(i) { return _arcaTexto(i, 'idImpuesto', true); });
      if (ids.indexOf('30') >= 0) res.condicionIva = 'Responsable Inscripto';
      else if (ids.indexOf('32') >= 0) res.condicionIva = 'Exento';
    }
  }
  if (res.estadoClave && res.estadoClave.toUpperCase() !== 'ACTIVO') {
    res.aviso = (res.aviso ? res.aviso + ' · ' : '') + 'La CUIT figura ' + res.estadoClave.toUpperCase() + ' en ARCA';
  }
  return res;
}

// ------------------------------------------------------------
// Padrón: Alcance 13 (respaldo)
// ------------------------------------------------------------
function _arcaA13(cfg, cuit) {
  var ta = _arcaTicket(cfg, ARCA_SERVICIO_A13);
  var body = '<a13:getPersona>' +
    '<token>' + _arcaEsc(ta.token) + '</token><sign>' + _arcaEsc(ta.sign) + '</sign>' +
    '<cuitRepresentada>' + cfg.cuit + '</cuitRepresentada><idPersona>' + cuit + '</idPersona>' +
    '</a13:getPersona>';
  var raiz = _arcaSoap(cfg.urls.a13, 'xmlns:a13="http://a13.soap.ws.server.puc.sr/"', body);
  return _arcaParsearA13(raiz);
}

function _arcaParsearA13(raiz) {
  var pr = _arcaBuscar(raiz, 'personaReturn');
  var p = pr ? _arcaHijo(pr, 'persona') : null;
  if (!p) throw new Error('ARCA (A13) respondió sin datos de la persona');
  var rs = _arcaTexto(p, 'razonSocial', true);
  var ap = _arcaTexto(p, 'apellido', true), no = _arcaTexto(p, 'nombre', true);
  var res = {
    fuente: 'a13',
    nombre: rs || [ap, no].filter(function(x) { return x; }).join(' '),
    tipoPersona: _arcaTexto(p, 'tipoPersona', true),
    estadoClave: _arcaTexto(p, 'estadoClave', true),
    condicionIva: '', domicilio: '', aviso: ''
  };
  var doms = _arcaHijos(p, 'domicilio');
  var fiscal = doms.filter(function(d) { return _arcaTexto(d, 'tipoDomicilio', true).toUpperCase() === 'FISCAL'; })[0] || doms[0];
  if (fiscal) res.domicilio = _arcaArmarDomicilio(fiscal);
  if (res.estadoClave && res.estadoClave.toUpperCase() !== 'ACTIVO') res.aviso = 'La CUIT figura ' + res.estadoClave.toUpperCase() + ' en ARCA';
  return res;
}

function _arcaArmarDomicilio(dom) {
  var dir = _arcaTexto(dom, 'direccion', true);
  if (!dir) dir = [_arcaTexto(dom, 'calle', true), _arcaTexto(dom, 'numero', true)].filter(function(x) { return x; }).join(' ');
  var cp = _arcaTexto(dom, 'codPostal', true) || _arcaTexto(dom, 'codigoPostal', true);
  var loc = _arcaTexto(dom, 'localidad', true);
  var prov = _arcaTexto(dom, 'descripcionProvincia', true);
  return [dir, [cp, loc].filter(function(x) { return x; }).join(' '), prov]
    .filter(function(x) { return x; }).join(', ');
}

// ------------------------------------------------------------
// SOAP + XML
// ------------------------------------------------------------
function _arcaSoap(url, nsDecl, body) {
  var sobre = '<?xml version="1.0" encoding="UTF-8"?>' +
    '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" ' + nsDecl + '>' +
    '<soapenv:Header/><soapenv:Body>' + body + '</soapenv:Body></soapenv:Envelope>';
  var resp;
  try {
    resp = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'text/xml; charset=utf-8',
      headers: { SOAPAction: '""' },
      payload: sobre,
      muteHttpExceptions: true
    });
  } catch (e) {
    throw new Error('No se pudo conectar con ARCA: ' + e.message);
  }
  var codigo = resp.getResponseCode(), texto = resp.getContentText('UTF-8');
  var doc;
  try { doc = XmlService.parse(texto); }
  catch (e) { throw new Error('ARCA respondió algo inesperado (HTTP ' + codigo + ')'); }
  var raiz = doc.getRootElement();
  var fault = _arcaBuscar(raiz, 'faultstring');
  if (fault) throw new Error(fault.getText() || ('Error de ARCA (HTTP ' + codigo + ')'));
  if (codigo >= 400) throw new Error('Error de ARCA (HTTP ' + codigo + ')');
  return raiz;
}

function _arcaEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Primer descendiente con ese nombre local (ignora prefijos de namespace)
function _arcaBuscar(el, nombre) {
  if (!el) return null;
  if (el.getName() === nombre) return el;
  var hijos = el.getChildren();
  for (var i = 0; i < hijos.length; i++) {
    var r = _arcaBuscar(hijos[i], nombre);
    if (r) return r;
  }
  return null;
}
function _arcaHijos(el, nombre) {
  if (!el) return [];
  return el.getChildren().filter(function(h) { return h.getName() === nombre; });
}
function _arcaHijo(el, nombre) {
  return _arcaHijos(el, nombre)[0] || null;
}
// soloHijo=true: busca solo entre los hijos directos; si no, en cualquier nivel
function _arcaTexto(el, nombre, soloHijo) {
  var x = soloHijo ? _arcaHijo(el, nombre) : _arcaBuscar(el, nombre);
  return x ? String(x.getText() || '').trim() : '';
}

// ------------------------------------------------------------
// Firma CMS (PKCS#7 SignedData) del pedido de acceso
// ------------------------------------------------------------
var _ARCA_OID = {
  data:          '1.2.840.113549.1.7.1',
  signedData:    '1.2.840.113549.1.7.2',
  sha256:        '2.16.840.1.101.3.4.2.1',
  rsa:           '1.2.840.113549.1.1.1',
  contentType:   '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime:   '1.2.840.113549.1.9.5'
};

// Devuelve el CMS en base64, listo para loginCms
function _arcaFirmarCMS(tra, certDer, keyDer) {
  var cert = _arcaLeerCertificado(certDer);
  var contenido = _arcaUtf8(tra);
  var algSha256 = _arcaSeq([_arcaOid(_ARCA_OID.sha256), [0x05, 0x00]]);
  var algRsa = _arcaSeq([_arcaOid(_ARCA_OID.rsa), [0x05, 0x00]]);
  var sid = _arcaSeq([cert.issuer, cert.serial]);
  var signerInfo;

  if (typeof BigInt === 'function') {
    // Igual que "openssl smime -sign": con atributos firmados (contentType, signingTime, messageDigest)
    var clave = _arcaLeerClave(keyDer);
    var atributos = [
      _arcaSeq([_arcaOid(_ARCA_OID.contentType), _arcaTlv(0x31, _arcaOid(_ARCA_OID.data))]),
      _arcaSeq([_arcaOid(_ARCA_OID.signingTime), _arcaTlv(0x31, _arcaTlv(0x17, _arcaUtf8(
        Utilities.formatDate(new Date(), 'UTC', 'yyMMddHHmmss') + 'Z')))]),
      _arcaSeq([_arcaOid(_ARCA_OID.messageDigest), _arcaTlv(0x31, _arcaTlv(0x04, _arcaSha256(contenido)))])
    ];
    atributos.sort(_arcaCompararBytes); // DER: SET OF ordenado
    var attrsCuerpo = _arcaConcat(atributos);
    var firma = _arcaFirmarRsa(clave, _arcaTlv(0x31, attrsCuerpo));
    signerInfo = _arcaSeq([_arcaInt([1]), sid, algSha256, _arcaTlv(0xA0, attrsCuerpo), algRsa, _arcaTlv(0x04, firma)]);
  } else {
    // Sin BigInt: firma directa del contenido con la función nativa de Apps Script
    var pem = _arcaClavePkcs8Pem(keyDer);
    var firmaNat = _arcaU(Utilities.computeRsaSha256Signature(tra, pem));
    signerInfo = _arcaSeq([_arcaInt([1]), sid, algSha256, algRsa, _arcaTlv(0x04, firmaNat)]);
  }

  var signedData = _arcaSeq([
    _arcaInt([1]),
    _arcaTlv(0x31, algSha256),
    _arcaSeq([_arcaOid(_ARCA_OID.data), _arcaTlv(0xA0, _arcaTlv(0x04, contenido))]),
    _arcaTlv(0xA0, certDer),
    _arcaTlv(0x31, signerInfo)
  ]);
  var contentInfo = _arcaSeq([_arcaOid(_ARCA_OID.signedData), _arcaTlv(0xA0, signedData)]);
  return Utilities.base64Encode(_arcaS(contentInfo));
}

// Emisor y número de serie del certificado (TLV completos, tal cual vienen)
function _arcaLeerCertificado(der) {
  var cert = _arcaDerLeer(der, 0);
  if (cert.tag !== 0x30) throw new Error('El certificado no tiene el formato esperado');
  var tbs = _arcaDerLeer(der, cert.ini);
  var p = tbs.ini;
  var x = _arcaDerLeer(der, p);
  if (x.tag === 0xA0) { p = x.fin; x = _arcaDerLeer(der, p); } // versión
  if (x.tag !== 0x02) throw new Error('El certificado no tiene número de serie');
  var serial = der.slice(x.pos, x.fin), serialValor = der.slice(x.ini, x.fin);
  p = x.fin;
  p = _arcaDerLeer(der, p).fin; // algoritmo de firma
  var iss = _arcaDerLeer(der, p);
  if (iss.tag !== 0x30) throw new Error('El certificado no tiene emisor');
  return { issuer: der.slice(iss.pos, iss.fin), serial: serial, serialValor: serialValor };
}

// Clave RSA PKCS#1 o PKCS#8 → componentes (como arrays de bytes)
function _arcaLeerClave(der) {
  var top = _arcaDerLeer(der, 0);
  if (top.tag !== 0x30) throw new Error('La clave privada no tiene el formato esperado');
  var a = _arcaDerLeer(der, top.ini);
  var b = _arcaDerLeer(der, a.fin);
  var pk1 = der, p;
  if (b.tag === 0x30) { // PKCS#8: versión, algoritmo, OCTET STRING con la clave PKCS#1
    var oct = _arcaDerLeer(der, b.fin);
    if (oct.tag !== 0x04) throw new Error('La clave privada no tiene el formato esperado');
    pk1 = der.slice(oct.ini, oct.fin);
    var t1 = _arcaDerLeer(pk1, 0);
    p = _arcaDerLeer(pk1, t1.ini).fin;
  } else {
    p = a.fin;
  }
  var campos = [];
  for (var i = 0; i < 8; i++) {
    var e = _arcaDerLeer(pk1, p);
    if (e.tag !== 0x02) throw new Error('La clave privada no es RSA');
    var v = pk1.slice(e.ini, e.fin);
    while (v.length > 1 && v[0] === 0) v = v.slice(1);
    campos.push(v);
    p = e.fin;
  }
  return { n: campos[0], e: campos[1], d: campos[2], p: campos[3], q: campos[4], dp: campos[5], dq: campos[6], qi: campos[7], pkcs1: pk1 };
}

function _arcaClavePkcs8Pem(keyDer) {
  var k = _arcaLeerClave(keyDer);
  // Si ya era PKCS#8 se usa tal cual; si era PKCS#1 ("BEGIN RSA PRIVATE KEY") se envuelve
  var der = k.pkcs1 !== keyDer ? keyDer
    : _arcaSeq([_arcaInt([0]), _arcaSeq([_arcaOid(_ARCA_OID.rsa), [0x05, 0x00]]), _arcaTlv(0x04, k.pkcs1)]);
  var b64 = Utilities.base64Encode(_arcaS(der)).replace(/(.{64})/g, '$1\n');
  return '-----BEGIN PRIVATE KEY-----\n' + b64 + '\n-----END PRIVATE KEY-----\n';
}

// RSASSA-PKCS1-v1_5 con SHA-256 (BigInt + CRT)
function _arcaFirmarRsa(clave, mensaje) {
  var hash = _arcaSha256(mensaje);
  var digestInfo = [0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20].concat(hash);
  var k = clave.n.length;
  if (k < digestInfo.length + 11) throw new Error('La clave RSA es demasiado chica');
  var em = [0x00, 0x01];
  for (var i = 0; i < k - digestInfo.length - 3; i++) em.push(0xFF);
  em.push(0x00);
  em = em.concat(digestInfo);

  var m = _arcaBig(em);
  var p = _arcaBig(clave.p), q = _arcaBig(clave.q);
  var m1 = _arcaModPow(m % p, _arcaBig(clave.dp), p);
  var m2 = _arcaModPow(m % q, _arcaBig(clave.dq), q);
  var h = (_arcaBig(clave.qi) * (((m1 - m2) % p) + p)) % p;
  var s = m2 + h * q;
  // Control: s^e mod n tiene que volver a dar el mensaje
  if (_arcaModPow(s, _arcaBig(clave.e), _arcaBig(clave.n)) !== m) throw new Error('La clave privada no es consistente');
  return _arcaBigABytes(s, k);
}

function _arcaModPow(base, exp, mod) {
  var CERO = BigInt(0), UNO = BigInt(1);
  var r = UNO;
  base = base % mod;
  while (exp > CERO) {
    if ((exp & UNO) === UNO) r = (r * base) % mod;
    exp = exp >> UNO;
    base = (base * base) % mod;
  }
  return r;
}
function _arcaBig(bytes) {
  var h = _arcaHex(bytes);
  return BigInt('0x' + (h || '0'));
}
function _arcaBigABytes(x, largo) {
  var h = x.toString(16);
  if (h.length % 2) h = '0' + h;
  var out = [];
  for (var i = 0; i < h.length; i += 2) out.push(parseInt(h.substr(i, 2), 16));
  while (out.length < largo) out.unshift(0);
  return out;
}

// ------------------------------------------------------------
// DER / bytes
// ------------------------------------------------------------
function _arcaPemABytes(pem) {
  var b64 = String(pem).replace(/-----[^-]+-----/g, '').replace(/[^A-Za-z0-9+\/=]/g, '');
  if (!b64) throw new Error('el contenido está vacío');
  return _arcaU(Utilities.base64Decode(b64));
}
function _arcaDerLeer(b, pos) {
  if (pos >= b.length) throw new Error('Estructura DER incompleta');
  var tag = b[pos], len = b[pos + 1], hl = 2;
  if (len & 0x80) {
    var nb = len & 0x7f;
    len = 0;
    for (var i = 0; i < nb; i++) len = len * 256 + b[pos + 2 + i];
    hl = 2 + nb;
  }
  var fin = pos + hl + len;
  if (fin > b.length) throw new Error('Estructura DER incompleta');
  return { tag: tag, pos: pos, ini: pos + hl, fin: fin };
}
function _arcaLen(n) {
  if (n < 128) return [n];
  var out = [];
  while (n > 0) { out.unshift(n & 0xff); n = Math.floor(n / 256); }
  return [0x80 | out.length].concat(out);
}
function _arcaTlv(tag, contenido) {
  var out = [tag].concat(_arcaLen(contenido.length));
  for (var i = 0; i < contenido.length; i++) out.push(contenido[i]);
  return out;
}
function _arcaConcat(partes) {
  var out = [];
  partes.forEach(function(p) { for (var i = 0; i < p.length; i++) out.push(p[i]); });
  return out;
}
function _arcaSeq(partes) { return _arcaTlv(0x30, _arcaConcat(partes)); }
function _arcaInt(bytes) { return _arcaTlv(0x02, bytes); }
function _arcaOid(oid) {
  var p = oid.split('.').map(Number);
  var out = [40 * p[0] + p[1]];
  for (var i = 2; i < p.length; i++) {
    var v = p[i], tmp = [v & 0x7f];
    v = Math.floor(v / 128);
    while (v > 0) { tmp.unshift(0x80 | (v & 0x7f)); v = Math.floor(v / 128); }
    out = out.concat(tmp);
  }
  return _arcaTlv(0x06, out);
}
function _arcaCompararBytes(a, b) {
  for (var i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}
function _arcaUtf8(s) { return _arcaU(Utilities.newBlob(s).getBytes()); }
function _arcaSha256(bytes) { return _arcaU(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, _arcaS(bytes))); }
function _arcaU(bytes) { var o = []; for (var i = 0; i < bytes.length; i++) o.push(bytes[i] & 0xff); return o; }
function _arcaS(bytes) { var o = []; for (var i = 0; i < bytes.length; i++) o.push(bytes[i] > 127 ? bytes[i] - 256 : bytes[i]); return o; }
function _arcaHex(bytes) {
  var h = '';
  for (var i = 0; i < bytes.length; i++) h += ('0' + (bytes[i] & 0xff).toString(16)).slice(-2);
  return h;
}
