# Ponte WhatsApp por QR (nao oficial)

Servico Node + Baileys que conecta o WhatsApp ao CRM Markes Evolution por QR Code.

Rotas: GET /status, GET /qr, POST /send, POST /logout, POST /webhook. Header x-api-key em todas.

Travas: aquecimento gradual, limite por hora e por dia, janela 8h-20h sem domingo, presenca digitando, intervalo aleatorio, bloqueio de links e pausa automatica em sinal de risco.
