const express = require('express');
const os = require('os');
const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);

app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'UP',
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

app.get('/api/info', (req, res) => {
  res.status(200).json({
    modulo: '0614 - Despliegue de Aplicaciones Web',
    entorno: 'Laboratorio Integrador',
    hostname: os.hostname(),
    protocolo_recibido: req.protocol,
    ip_cliente_propagada: req.ip,
    headers: {
      host: req.headers['host'],
      'x-forwarded-for': req.headers['x-forwarded-for'] || null,
      'x-forwarded-proto': req.headers['x-forwarded-proto'] || null
    }
  });
});

app.listen(PORT, () => {
  console.log(`Servidor de aplicaciones ejecutándose en puerto ${PORT}`);
});
