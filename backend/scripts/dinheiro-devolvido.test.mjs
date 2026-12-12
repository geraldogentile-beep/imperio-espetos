// Testa o troco em dinheiro de quem paga no cartão/Pix (pedido da dona,
// 11/12/2026): a conta é R$ 50, o cliente passa R$ 55 na maquininha e leva
// R$ 5 da gaveta. O faturamento fica em 50, o cartão bate com a maquininha
// (55) e a gaveta desconta os 5 sozinha.
//
// Precisa de MongoDB e do simulador da Focus. Roda assim, dentro de backend/:
//   node scripts/focus-simulador.mjs &
//   MONGO_URI=mongodb://127.0.0.1:27017/teste_x PORT=3997 JWT_SECRET=teste-local PIN_DONO=9999 \
//     FOCUS_BASE_URL=http://localhost:3989 node server.js &
//   TESTE_URL=http://localhost:3997 node scripts/dinheiro-devolvido.test.mjs
//
// Use um banco novo: o teste abre e fecha o caixa.

import "dotenv/config";

const BASE = process.env.TESTE_URL || "http://localhost:3000";
const SIM = process.env.FOCUS_SIM_URL || "http://localhost:3989";
const TOKEN_SIM = process.env.FOCUS_SIM_TOKEN || "tok-teste";

let falhas = 0;
const ok = (c, m) => { console.log((c ? "  OK   " : "  FALHA") + "  " + m); if (!c) falhas++; };

const token = await (async () => {
  const r = await fetch(`${BASE}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: process.env.TESTE_PIN || "9999" }) });
  if (!r.ok) throw new Error(`login falhou: ${r.status}`);
  return (await r.json()).token;
})();
const api = async (metodo, rota, corpo) => {
  const r = await fetch(BASE + rota, { method: metodo, headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: corpo ? JSON.stringify(corpo) : undefined });
  return { status: r.status, corpo: await r.json().catch(() => ({})) };
};
const cardapio = (await api("GET", "/cardapio")).corpo;
const ALCATRA = cardapio.find(i => /^alcatra$/i.test(i.nome));
if (!ALCATRA) throw new Error("cardapio local sem Alcatra: espere o 'Cardápio inicializado' no log do servidor");
// Conta de exatamente R$ 50 com o preço que estiver no cardápio
const conta = (mesa, extra) => ({
  mesa, itens: [{ id: ALCATRA.id, nome: ALCATRA.nome, qty: 1, preco: 50 }], subtotal: 50, desconto: 0, total: 50,
  fechamento: new Date().toISOString(), ...extra,
});
const soma = (l) => +(l || []).reduce((s, p) => s + (Number(p.valor) || 0), 0).toFixed(2);

console.log(`\nServidor: ${BASE}   Simulador: ${SIM}\n`);

const saude = await (await fetch(BASE + "/health")).json();
ok((saude.recursos || []).includes("dinheiroDevolvido"), `o /health anuncia o recurso (${JSON.stringify(saude.recursos)})`);
await api("POST", "/caixa/abrir", { valor: 100 });

const vendas = {};
console.log("\n=== 1) conta 50, passa 55 no crédito, leva 5 ===");
{
  const r = await api("POST", "/vendas-salao", conta(81, { pagamentos: [{ tipo: "credito", valor: 55 }], dinheiroDevolvido: 5 }));
  ok(r.status === 201, `gravou (HTTP ${r.status}) ${r.corpo.erro || ""}`);
  ok(r.corpo.total === 50 && r.corpo.dinheiroDevolvido === 5, `total ${r.corpo.total}, troco em dinheiro ${r.corpo.dinheiroDevolvido}`);
  ok(r.corpo.pagamentos?.[0]?.tipo === "cartao" && r.corpo.pagamentos?.[0]?.cartao === "credito" && r.corpo.pagamentos?.[0]?.valor === 55, `cartão 55, como na maquininha (${JSON.stringify(r.corpo.pagamentos)})`);
  vendas.credito = r.corpo;
}

console.log("\n=== 2) Pix numa forma só: o valor do Pix já vem com o troco ===");
{
  const r = await api("POST", "/vendas-salao", conta(82, { pagamento: "pix", dinheiroDevolvido: 10 }));
  ok(r.status === 201 && r.corpo.pagamentos?.[0]?.valor === 60 && r.corpo.total === 50, `Pix ${r.corpo.pagamentos?.[0]?.valor}, total ${r.corpo.total} ${r.corpo.erro || ""}`);
}

console.log("\n=== 3) dividido: 20 em dinheiro + 35 no débito, leva 5 ===");
{
  const r = await api("POST", "/vendas-salao", conta(83, { pagamentos: [{ tipo: "dinheiro", valor: 20 }, { tipo: "debito", valor: 35 }], dinheiroDevolvido: 5 }));
  ok(r.status === 201 && soma(r.corpo.pagamentos) === 55, `gravou, pagamentos somam ${soma(r.corpo.pagamentos)} ${r.corpo.erro || ""}`);
  vendas.dividido = r.corpo;
}

console.log("\n=== 4) o que não pode ===");
{
  const r1 = await api("POST", "/vendas-salao", conta(84, { pagamento: "dinheiro", dinheiroDevolvido: 5 }));
  ok(r1.status === 400 && /cart[aã]o ou no Pix/i.test(r1.corpo.erro), `só dinheiro: recusado (${r1.corpo.erro})`);
  const r2 = await api("POST", "/vendas-salao", conta(84, { pagamentos: [{ tipo: "credito", valor: 50 }], dinheiroDevolvido: 5 }));
  ok(r2.status === 400 && /troco em dinheiro/i.test(r2.corpo.erro), `cartão sem os 5 a mais: recusado (${r2.corpo.erro})`);
  const r3 = await api("POST", "/vendas-salao", conta(84, { pagamentos: [{ tipo: "dinheiro", valor: 52 }, { tipo: "pix", valor: 3 }], dinheiroDevolvido: 5 }));
  ok(r3.status === 400, `troco maior que a parte no Pix: recusado (${r3.corpo.erro})`);
  const r4 = await api("POST", "/vendas-salao", conta(84, { pagamento: "pix", dinheiroDevolvido: 5000 }));
  ok(r4.status === 400 && /1\.000/.test(r4.corpo.erro), `valor absurdo: recusado (${r4.corpo.erro})`);
  const r5 = await api("POST", "/vendas-salao", conta(84, { pagamento: "pix", dinheiroDevolvido: -5 }));
  ok(r5.status === 400, `negativo: recusado (${r5.corpo.erro})`);
}

console.log("\n=== 5) a gaveta desconta o troco em dinheiro ===");
{
  // Dinheiro que entrou: 20 (cenário 3). Saiu de troco: 5 + 10 + 5 = 20.
  const c = (await api("GET", "/caixa/conferencia")).corpo;
  ok(c.dinheiroDevolvido === 20, `troco em dinheiro somado: ${c.dinheiroDevolvido}`);
  ok(c.esperadoSemDelivery === 100 + 20 - 20, `gaveta esperada ${c.esperadoSemDelivery} (100 de abertura + 20 em dinheiro - 20 de troco)`);
  const mov = (c.movimentos || []).filter(m => m.tipo === "devolvido");
  ok(mov.length === 3 && mov.some(m => /mesa 81/.test(m.motivo)), `cada troco aparece na lista da gaveta (${mov.map(m => m.motivo + " " + m.valor).join("; ")})`);
}

console.log("\n=== 6) corrigir: esqueceram de marcar o troco ===");
{
  const v = (await api("POST", "/vendas-salao", conta(85, { pagamento: "pix" }))).corpo;
  const r = await api("PUT", `/vendas-salao/${v._id}`, { dinheiroDevolvido: 5, pagamentos: [{ tipo: "pix", valor: 55 }], motivo: "teste" });
  ok(r.status === 200 && r.corpo.venda?.dinheiroDevolvido === 5 && r.corpo.venda?.total === 50 && soma(r.corpo.venda?.pagamentos) === 55,
    `troco 5, total 50, Pix 55 ${r.corpo.erro || ""}`);
  ok((r.corpo.alterou || []).includes("dinheiroDevolvido"), `a trilha registra (${JSON.stringify(r.corpo.alterou)})`);
  // Venda sem troco: corrigir o nome não inventa o campo
  const w = (await api("POST", "/vendas-salao", conta(86, { pagamento: "pix" }))).corpo;
  const c = await api("PUT", `/vendas-salao/${w._id}`, { cliente: "Fulano", motivo: "teste" });
  ok(c.status === 200 && JSON.stringify(c.corpo.alterou) === JSON.stringify(["cliente"]), `só o nome mudou (${JSON.stringify(c.corpo.alterou)})`);
  // Corrigir o desconto de uma venda com troco mantém o troco na conta
  const d = await api("PUT", `/vendas-salao/${vendas.credito._id}`, { desconto: 2, pagamentos: [{ tipo: "credito", valor: 53 }], motivo: "teste" });
  ok(d.status === 200 && d.corpo.venda?.total === 48 && d.corpo.venda?.dinheiroDevolvido === 5, `desconto 2: total 48, crédito 53, troco 5 ${d.corpo.erro || ""}`);
  vendas.credito = d.corpo.venda || vendas.credito;
}

console.log("\n=== 7) nota fiscal: o troco em dinheiro não entra ===");
{
  const cfg = await api("PUT", "/config/fiscal", {
    ativo: true, ambiente: "homologacao", provedor: "focusnfe", apiToken: TOKEN_SIM,
    cnpj: "12.345.678/0001-95", padroes: { ncm: "16025000", cfop: "5101", csosn: "102", origem: "0", unidade: "UN" },
    cartaoCodigo: "03", pixCodigo: "20", pisCst: "49", cofinsCst: "49",
  });
  ok(cfg.status === 200, `config fiscal de teste (HTTP ${cfg.status})`);
  const notaDe = async (venda) => {
    const r = await api("POST", "/notas/emitir", { vendaId: venda._id });
    const lista = (await api("GET", "/notas")).corpo;
    const reg = (lista.notas || lista).find(n => String(n._id) === String(r.corpo.notaId));
    const sim = (await (await fetch(SIM + "/__notas")).json()).find(n => n.ref === reg?.refExterna);
    return { r, fp: sim?.corpo?.formas_pagamento || [] };
  };
  const a = await notaDe(vendas.credito);
  ok(a.r.status === 200, `crédito 53 com troco 5: autorizada (HTTP ${a.r.status}) ${a.r.corpo.erro || ""}`);
  ok(a.fp.length === 1 && a.fp[0].forma_pagamento === "03" && Number(a.fp[0].valor_pagamento) === 48, `na nota: crédito R$ 48 (${JSON.stringify(a.fp)})`);
  const b = await notaDe(vendas.dividido);
  ok(b.r.status === 200, `dinheiro 20 + débito 35 com troco 5: autorizada (HTTP ${b.r.status}) ${b.r.corpo.erro || ""}`);
  const din = b.fp.find(p => p.forma_pagamento === "01"), deb = b.fp.find(p => p.forma_pagamento === "04");
  ok(Number(din?.valor_pagamento) === 20 && Number(deb?.valor_pagamento) === 30, `na nota: dinheiro 20 + débito 30 (${JSON.stringify(b.fp)})`);
}

console.log("\n=== 8) fechamento do caixa ===");
{
  const lista = (await api("GET", "/vendas-salao")).corpo;
  const devolvido = +lista.reduce((s, v) => s + (Number(v.dinheiroDevolvido) || 0), 0).toFixed(2);
  // Gaveta: 100 de abertura + 20 que entrou em dinheiro - todo o troco em dinheiro
  const gaveta = +(100 + 20 - devolvido).toFixed(2);
  const r = await api("POST", "/fechamento-dia", { obs: "teste troco em dinheiro", contado: gaveta });
  ok(r.status === 201 && r.corpo.caixa?.dinheiroDevolvido === devolvido, `caixa.dinheiroDevolvido ${r.corpo.caixa?.dinheiroDevolvido} (esperado ${devolvido}) ${r.corpo.erro || ""}`);
  ok(r.corpo.caixa?.esperado === gaveta && r.corpo.caixa?.diferenca === 0, `gaveta: esperado ${r.corpo.caixa?.esperado} (conta ${gaveta}), diferença ${r.corpo.caixa?.diferenca}`);
  const pagos = +Object.values(r.corpo.porPagamento || {}).reduce((s, v) => s + v, 0).toFixed(2);
  ok(pagos === +(r.corpo.totalSalao + devolvido).toFixed(2), `por forma de pagamento ${pagos} = salão ${r.corpo.totalSalao} + troco ${devolvido}`);
}

console.log(falhas ? `\n${falhas} FALHA(S)\n` : "\nTUDO PASSOU\n");
process.exit(falhas ? 1 : 0);
