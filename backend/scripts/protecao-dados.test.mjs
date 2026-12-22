// Botões e rotas que apagavam ou desfaziam dados reais (auditoria de 21/12/2026).
//
// Precisa de MongoDB. Roda assim, dentro de backend/ (servidor SEM
// PERMITIR_RESET_DADOS, como na produção):
//   TESTE_URL=http://localhost:3995 node scripts/protecao-dados.test.mjs
//
// - "Zerar dados de teste" apagava vendas, fechamentos e movimentações reais
//   e zerava o estoque.
// - "Zerar operação" (DELETE /mesas) apagava mesa aberta com consumo.
// - Editar um item do estoque regravava o saldo lido quando a tela abriu.

import "dotenv/config";

const BASE = process.env.TESTE_URL || "http://localhost:3000";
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
const mesaLivre = (id) => ({ id, status: "livre", garcom: "", obs: "", abertura: null, solicitadoPor: null, solicitadoEm: null, subComandas: [{ id: 1, label: "Comanda 1", cliente: "", itens: [], rodadas: [] }] });

console.log(`\nServidor: ${BASE}\n`);

console.log("=== 1) reset de dados desligado ===");
{
  const v = await api("POST", "/vendas-salao", { mesa: 31, itens: [{ id: 1, nome: "Alcatra", qty: 1, preco: 10 }], subtotal: 10, total: 10, pagamento: "pix", fechamento: new Date().toISOString() });
  ok(v.status === 201, `venda de referência gravada (HTTP ${v.status})`);
  const r = await api("POST", "/reset/dados-teste", { confirmar: "CONFIRMAR_RESET" });
  ok(r.status === 403, `reset recusado (HTTP ${r.status}: ${r.corpo.erro || ""})`);
  const lista = (await api("GET", "/vendas-salao")).corpo;
  const vendas = Array.isArray(lista) ? lista : (lista.vendas || []);
  ok(vendas.some(x => String(x._id) === String(v.corpo._id)), "a venda continua lá");
}

console.log("\n=== 2) zerar o salão não apaga mesa com consumo ===");
{
  await api("PUT", "/mesas/32", { dados: mesaLivre(32) });
  const comItem = { ...mesaLivre(33), status: "ocupada", subComandas: [{ id: 1, label: "Comanda 1", cliente: "DAVID", itens: [], rodadas: [{ id: "rz1", hora: "t", itens: [{ id: 1, nome: "Alcatra", qty: 2, preco: 10 }] }] }] };
  await api("PUT", "/mesas/33", { dados: comItem });
  const r = await api("DELETE", "/mesas");
  ok(r.status === 200 && (r.corpo.mantidas || []).includes(33), `respondeu ${r.status}, mantidas: ${JSON.stringify(r.corpo.mantidas)}`);
  const ids = ((await api("GET", "/mesas")).corpo.mesas || []).map(m => m.mesaId);
  ok(ids.includes(33), "a mesa 33, com a comanda do DAVID, continua");
  ok(!ids.includes(32), "a mesa 32, vazia, saiu");
}

console.log("\n=== 3) editar item do estoque não mexe no saldo ===");
{
  const c = await api("POST", "/estoque", { nome: "Kafta teste", unidade: "un", quantidade: 40, minimo: 5 });
  const id = c.corpo._id || c.corpo.item?._id;
  ok(!!id, `item criado com 40 (HTTP ${c.status})`);
  const aj = await api("POST", `/estoque/${id}/ajuste`, { quantidade: 28, motivo: "contagem" });
  ok(aj.status === 200 || aj.status === 201, `saldo ajustado para 28 (HTTP ${aj.status})`);
  // a tela abriu às 18h com 40 e a dona muda só o mínimo
  const e = await api("PUT", `/estoque/${id}`, { nome: "Kafta teste", quantidade: 40, minimo: 8, alertaEnviado: false });
  ok(e.status === 200, `edição aceita (HTTP ${e.status})`);
  const item = ((await api("GET", "/estoque")).corpo || []).find(x => String(x._id) === String(id));
  ok(item?.quantidade === 28, `saldo continua 28 (está ${item?.quantidade})`);
  ok(item?.minimo === 8, `mínimo mudou para 8 (${item?.minimo})`);
  await api("DELETE", `/estoque/${id}`);
}

console.log(falhas === 0 ? "\nTUDO PASSOU\n" : `\n${falhas} FALHA(S)\n`);
process.exit(falhas === 0 ? 0 : 1);
