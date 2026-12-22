// NFC-e com resultado em dúvida: nunca duas notas da mesma venda, e a venda
// não muda enquanto a nota está em processamento (auditoria de 21/12/2026).
//
// Precisa de MongoDB e de dois processos:
//   node scripts/focus-simulador.mjs                                  (porta 3989)
//   FOCUS_BASE_URL=http://localhost:3989 FOCUS_TIMEOUT_MS=1500 node server.js
// e então, dentro de backend/ (use um banco novo; o simulador também novo,
// porque o caso FORA só falha na primeira vez):
//   TESTE_URL=http://localhost:3000 FOCUS_SIM_URL=http://localhost:3989 node scripts/nfce-duvida.test.mjs
//
// - A Focus (ou o proxy dela) responde 5xx depois de mandar para a SEFAZ:
//   antes virava "erro", o painel oferecia emitir de novo com outra
//   referência e saíam duas notas.
// - Com a nota "processando", corrigir ou excluir a venda deixava o caixa
//   diferente da nota que a SEFAZ autorizou.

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
const notasDoSimulador = async (nome) => (await (await fetch(SIM + "/__notas")).json())
  .filter(n => (n.corpo?.items || []).some(i => i.descricao.includes(nome)));
const venda = async (nome, preco = 12) => {
  const r = await api("POST", "/vendas-salao", {
    mesa: 60, itens: [{ id: 95, nome, qty: 1, preco }], subtotal: preco, desconto: 0, total: preco, pagamento: "pix",
    fechamento: new Date().toISOString(),
  });
  if (r.status !== 201) throw new Error("venda nao gravou: " + JSON.stringify(r.corpo));
  return r.corpo;
};

console.log(`\nServidor: ${BASE}   Simulador: ${SIM}\n`);
{
  const r = await api("PUT", "/config/fiscal", {
    ativo: true, ambiente: "homologacao", provedor: "focusnfe", apiToken: TOKEN_SIM,
    cnpj: "12.345.678/0001-95", padroes: { ncm: "16025000", cfop: "5101", csosn: "102", origem: "0", unidade: "UN" },
    cartaoCodigo: "03", pixCodigo: "20", pisCst: "49", cofinsCst: "49",
  });
  if (r.status !== 200) throw new Error("config fiscal: " + JSON.stringify(r.corpo));
}

console.log("=== 1) autorizou, mas a resposta veio 502 ===");
{
  const v = await venda("Espeto GATEWAY");
  const r = await api("POST", "/notas/emitir", { vendaId: v._id });
  ok(r.status === 200, `a consulta achou a nota autorizada (HTTP ${r.status}) ${r.corpo.erro || ""}`);
  const outra = await api("POST", "/notas/emitir", { vendaId: v._id });
  ok(outra.status === 409, `não emite de novo (HTTP ${outra.status})`);
  ok((await notasDoSimulador("GATEWAY")).length === 1, "uma nota só na Focus");
}

console.log("\n=== 2) a Focus caiu antes de receber (503) ===");
{
  const v = await venda("Espeto FORA");
  const r = await api("POST", "/notas/emitir", { vendaId: v._id });
  ok(r.corpo.status === "erro" && /nao chegou/i.test(r.corpo.erro || ""), `fica como erro, com a nota inexistente na Focus (${r.corpo.status}: ${r.corpo.erro})`);
  const de_novo = await api("POST", "/notas/emitir", { vendaId: v._id });
  ok(de_novo.status === 200, `emitir de novo autoriza (HTTP ${de_novo.status}) ${de_novo.corpo.erro || ""}`);
  ok((await notasDoSimulador("FORA")).length === 1, "uma nota só na Focus");
}

console.log("\n=== 3) nota em processamento trava corrigir e excluir a venda ===");
{
  const v = await venda("Espeto LENTO", 20);
  const r = await api("POST", "/notas/emitir", { vendaId: v._id });
  // com FOCUS_TIMEOUT_MS=1500 a chamada estoura e a consulta também: incerto
  ok(r.status === 202 && r.corpo.status === "processando", `ficou em processamento (HTTP ${r.status}, ${r.corpo.status})`);
  if (r.corpo.status === "processando") {
    const corr = await api("PUT", "/vendas-salao/" + v._id, { desconto: 5, descontoTipo: "valor", motivo: "teste" });
    ok(corr.status === 409 && /processamento/i.test(corr.corpo.erro || ""), `corrigir recusado (HTTP ${corr.status}: ${corr.corpo.erro})`);
    const exc = await api("DELETE", "/vendas-salao/" + v._id);
    ok(exc.status === 409 && /processamento/i.test(exc.corpo.erro || ""), `excluir recusado (HTTP ${exc.status}: ${exc.corpo.erro})`);
    await new Promise(res => setTimeout(res, 3500));
    const c = await api("POST", `/notas/${r.corpo.notaId}/consultar`);
    ok(c.corpo.status === "autorizada", `consulta resolveu: ${c.corpo.status} ${c.corpo.erro || ""}`);
    const lista = (await api("GET", "/vendas-salao")).corpo;
    const atual = (Array.isArray(lista) ? lista : []).find(x => String(x._id) === String(v._id));
    ok(atual && atual.total === 20, `a venda continua com R$ 20, igual à nota (${atual?.total})`);
  }
}

console.log(falhas === 0 ? "\nTUDO PASSOU\n" : `\n${falhas} FALHA(S)\n`);
process.exit(falhas === 0 ? 0 : 1);
