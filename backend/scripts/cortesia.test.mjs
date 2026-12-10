// Testa a cortesia no fechamento da comanda (pedido dos donos, 09/12/2026):
// o dono marca um item como cortesia, ele sai do estoque e vai na nota, mas
// não é cobrado.
//
// Precisa de MongoDB e do simulador da Focus. Roda assim, dentro de backend/:
//   node scripts/focus-simulador.mjs &
//   MONGO_URI=mongodb://127.0.0.1:27017/teste_x PORT=3997 JWT_SECRET=teste-local PIN_DONO=9999 \
//     FOCUS_BASE_URL=http://localhost:3989 node server.js &
//   TESTE_URL=http://localhost:3997 node scripts/cortesia.test.mjs
//
// Use um banco novo: o teste fecha o caixa no fim.

import "dotenv/config";

const BASE = process.env.TESTE_URL || "http://localhost:3000";
const SIM = process.env.FOCUS_SIM_URL || "http://localhost:3989";
const TOKEN_SIM = process.env.FOCUS_SIM_TOKEN || "tok-teste";

let falhas = 0;
const ok = (c, m) => { console.log((c ? "  OK   " : "  FALHA") + "  " + m); if (!c) falhas++; };
const cent = (v) => Math.round(Number(v) * 100);

const token = await (async () => {
  const r = await fetch(`${BASE}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: process.env.TESTE_PIN || "9999" }) });
  if (!r.ok) throw new Error(`login falhou: ${r.status}`);
  return (await r.json()).token;
})();
const api = async (metodo, rota, corpo) => {
  const r = await fetch(BASE + rota, { method: metodo, headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: corpo ? JSON.stringify(corpo) : undefined });
  return { status: r.status, corpo: await r.json().catch(() => ({})) };
};

// Itens do cardápio inicial (inicializarDados): ids reais, para a baixa de
// estoque e a classificação fiscal acharem o item
const cardapio = (await api("GET", "/cardapio")).corpo;
const ALCATRA = cardapio.find(i => /^alcatra$/i.test(i.nome));
const COCA = cardapio.find(i => /coca-cola lata/i.test(i.nome));
if (!ALCATRA || !COCA) throw new Error("cardapio local sem Alcatra / Coca-Cola Lata: espere o 'Cardápio inicializado' no log do servidor");
const item = (c, qty, extra = {}) => ({ id: c.id, nome: c.nome, preco: c.preco, qty, ...extra });
const soma = (itens) => itens.reduce((s, i) => s + i.qty * i.preco, 0);
const r2 = (v) => parseFloat(Number(v).toFixed(2));

console.log(`\nServidor: ${BASE}   Simulador: ${SIM}`);
console.log(`Alcatra R$ ${ALCATRA.preco} · Coca-Cola Lata R$ ${COCA.preco}\n`);

// Estoque da Coca, para conferir que a cortesia também sai do estoque
const EST = "Coca lata (teste cortesia)";
await api("POST", "/estoque", { nome: EST, unidade: "un", quantidade: 50, minimo: 0, cardapioNomes: [COCA.nome] });
const saldoCoca = async () => Number((await api("GET", "/estoque")).corpo.find(e => e.nome === EST)?.quantidade);
const coca0 = await saldoCoca();

console.log("=== 1) uma Coca de cortesia: não cobra, mas sai do estoque ===");
let vendaParcial;
{
  const itens = [item(ALCATRA, 2), item(COCA, 1, { cortesia: 1 })];
  const subtotal = soma(itens), cortesia = COCA.preco, total = r2(subtotal - cortesia);
  const r = await api("POST", "/vendas-salao", { mesa: 71, itens, subtotal, cortesia, desconto: 0, total, pagamento: "pix", fechamento: new Date().toISOString() });
  ok(r.status === 201, `gravou (HTTP ${r.status}) ${r.corpo.erro || ""}`);
  ok(r.corpo.cortesia === COCA.preco && r.corpo.total === total, `cortesia R$ ${r.corpo.cortesia}, total R$ ${r.corpo.total} (esperado ${total})`);
  ok(r.corpo.itens?.[1]?.cortesia === 1 && r.corpo.itens?.[1]?.qty === 1, "a Coca continua na venda, marcada com 1 de cortesia");
  ok(r.corpo.pagamentos?.[0]?.valor === total, `pagamento só do cobrado: R$ ${r.corpo.pagamentos?.[0]?.valor}`);
  ok(await saldoCoca() === coca0 - 1, `estoque da Coca baixou 1 (${coca0} -> ${await saldoCoca()})`);
  vendaParcial = r.corpo;
}

console.log("\n=== 2) o servidor recalcula a cortesia e limita à quantidade ===");
{
  // 5 de cortesia num item com 1 unidade -> vale 1; o "cortesia" do corpo é ignorado
  const itens = [item(ALCATRA, 1), item(COCA, 1, { cortesia: 5 })];
  const subtotal = soma(itens), total = r2(subtotal - COCA.preco);
  const r = await api("POST", "/vendas-salao", { mesa: 72, itens, subtotal, cortesia: 999, desconto: 0, total, pagamento: "dinheiro", fechamento: new Date().toISOString() });
  ok(r.status === 201 && r.corpo.itens[1].cortesia === 1 && r.corpo.cortesia === COCA.preco, `limitou a 1 e recalculou R$ ${r.corpo.cortesia}`);
  // Total que ignora a cortesia não fecha
  const r3 = await api("POST", "/vendas-salao", { mesa: 72, itens, subtotal, desconto: 0, total: subtotal, pagamento: "pix", fechamento: new Date().toISOString() });
  ok(r3.status === 400 && /cortesia/i.test(r3.corpo.erro), `total sem descontar a cortesia recusado: ${r3.corpo.erro}`);
}

console.log("\n=== 3) cortesia + 10% de desconto: o desconto vale sobre o que sobrou ===");
{
  const itens = [item(ALCATRA, 3), item(COCA, 2, { cortesia: 1 })];
  const subtotal = soma(itens), cortesia = COCA.preco;
  const desconto = r2((subtotal - cortesia) * 0.10), total = r2(subtotal - cortesia - desconto);
  const r = await api("POST", "/vendas-salao", { mesa: 73, itens, subtotal, desconto, descontoTipo: "percentual", descontoInfo: "10%", total, pagamento: "credito", fechamento: new Date().toISOString() });
  ok(r.status === 201 && r.corpo.total === total && r.corpo.desconto === desconto && r.corpo.cortesia === cortesia,
    `subtotal ${subtotal} - cortesia ${r.corpo.cortesia} - desconto ${r.corpo.desconto} = ${r.corpo.total} ${r.corpo.erro || ""}`);
}

console.log("\n=== 4) comanda toda em cortesia ===");
let vendaToda;
{
  const itens = [item(ALCATRA, 1, { cortesia: 1 }), item(COCA, 1, { cortesia: 1 })];
  const subtotal = soma(itens);
  const r = await api("POST", "/vendas-salao", { mesa: 74, cliente: "Amigo", itens, subtotal, desconto: 0, total: 0, pagamento: "pix", fechamento: new Date().toISOString() });
  ok(r.status === 201, `gravou com total zero (HTTP ${r.status}) ${r.corpo.erro || ""}`);
  ok(r.corpo.pagamento === "cortesia" && Array.isArray(r.corpo.pagamentos) && r.corpo.pagamentos.length === 0, `sem pagamento: "${r.corpo.pagamento}", ${JSON.stringify(r.corpo.pagamentos)}`);
  ok(r.corpo.cortesia === r2(subtotal), `cortesia = subtotal (R$ ${r.corpo.cortesia})`);
  vendaToda = r.corpo;

  const semCortesia = await api("POST", "/vendas-salao", { mesa: 74, itens: [item(ALCATRA, 1)], subtotal: ALCATRA.preco, desconto: 0, total: 0, pagamento: "pix" });
  ok(semCortesia.status === 400, `total zero sem cortesia recusado: ${semCortesia.corpo.erro}`);
  // Parte cortesia + desconto no resto até zerar: tem que marcar tudo como cortesia
  const meio = [item(ALCATRA, 1), item(COCA, 1, { cortesia: 1 })];
  const comDesc = await api("POST", "/vendas-salao", { mesa: 74, itens: meio, subtotal: soma(meio), desconto: ALCATRA.preco, total: 0, pagamento: "pix" });
  ok(comDesc.status === 400 && /cortesia/i.test(comDesc.corpo.erro), `zerar com desconto recusado: ${comDesc.corpo.erro}`);
  const comGorjeta = await api("POST", "/vendas-salao", { mesa: 74, itens, subtotal, desconto: 0, total: 0, gorjeta: 5, pagamento: "pix" });
  ok(comGorjeta.status === 400, `gorjeta numa comanda sem cobrança recusada: ${comGorjeta.corpo.erro}`);
}

console.log("\n=== 5) corrigir venda com cortesia ===");
{
  // Desconto de R$ 2 depois: total = subtotal - cortesia - 2
  const esperado = r2(vendaParcial.subtotal - vendaParcial.cortesia - 2);
  const r = await api("PUT", `/vendas-salao/${vendaParcial._id}`, { desconto: 2, total: esperado, pagamentos: [{ tipo: "pix", valor: esperado }], motivo: "teste" });
  ok(r.status === 200 && r.corpo.venda?.total === esperado && r.corpo.venda?.cortesia === vendaParcial.cortesia,
    `total ${r.corpo.venda?.total} (esperado ${esperado}), cortesia intacta ${r.corpo.venda?.cortesia} ${r.corpo.erro || ""}`);
  ok(!(r.corpo.alterou || []).includes("cortesia"), `a trilha não registra a cortesia como mudada (${JSON.stringify(r.corpo.alterou)})`);
  // Comanda toda em cortesia: só nome e mesa mudam
  const t = await api("PUT", `/vendas-salao/${vendaToda._id}`, { cliente: "Amigo do dono", desconto: 3, pagamentos: [{ tipo: "pix", valor: 1 }], motivo: "teste" });
  ok(t.status === 200 && t.corpo.venda?.cliente === "Amigo do dono" && t.corpo.venda?.pagamento === "cortesia" && t.corpo.venda?.total === 0 && !t.corpo.venda?.desconto,
    `nome corrigido, valores intactos (${t.corpo.venda?.pagamento}, R$ ${t.corpo.venda?.total}) ${t.corpo.erro || ""}`);
  // Venda antiga, sem cortesia: corrigir não inventa o campo
  const v = (await api("POST", "/vendas-salao", { mesa: 75, itens: [item(ALCATRA, 1)], subtotal: ALCATRA.preco, desconto: 0, total: ALCATRA.preco, pagamento: "pix" })).corpo;
  const c = await api("PUT", `/vendas-salao/${v._id}`, { cliente: "Fulano", motivo: "teste" });
  ok(c.status === 200 && JSON.stringify(c.corpo.alterou) === JSON.stringify(["cliente"]), `venda sem cortesia: só o nome mudou (${JSON.stringify(c.corpo.alterou)})`);
  // Defeito antigo (24/11 e 26/11/2026): corrigir o desconto não mudava o total
  const d = await api("PUT", `/vendas-salao/${v._id}`, { desconto: 1, pagamentos: [{ tipo: "pix", valor: ALCATRA.preco - 1 }], motivo: "teste" });
  ok(d.status === 200 && d.corpo.venda?.total === ALCATRA.preco - 1, `desconto corrigido muda o total: R$ ${d.corpo.venda?.total} (esperado ${ALCATRA.preco - 1}) ${d.corpo.erro || ""}`);
}

console.log("\n=== 6) nota fiscal ===");
{
  const cfg = await api("PUT", "/config/fiscal", {
    ativo: true, ambiente: "homologacao", provedor: "focusnfe", apiToken: TOKEN_SIM,
    cnpj: "12.345.678/0001-95", padroes: { ncm: "16025000", cfop: "5101", csosn: "102", origem: "0", unidade: "UN" },
    cartaoCodigo: "03", pixCodigo: "20", pisCst: "49", cofinsCst: "49",
  });
  ok(cfg.status === 200, `config fiscal de teste (HTTP ${cfg.status})`);
  // A Coca do cardápio inicial pode estar sem CEST: dá um, para a nota passar
  await api("PUT", `/cardapio/${COCA.id}`, { fiscal: { ncm: "22021000", cfop: "5405", csosn: "500", cest: "0301002", origem: "0", unidade: "UN" } });

  const r = await api("POST", "/notas/emitir", { vendaId: vendaParcial._id });
  ok(r.status === 200, `venda com cortesia: nota autorizada (HTTP ${r.status}) ${r.corpo.erro || ""} ${JSON.stringify(r.corpo.detalhes || "")}`);
  const lista = (await api("GET", "/notas")).corpo;
  const registro = (lista.notas || lista).find(n => String(n._id) === String(r.corpo.notaId));
  const nota = (await (await fetch(SIM + "/__notas")).json()).find(n => n.ref === registro?.refExterna);
  const its = nota?.corpo?.items || [];
  const bruto = its.reduce((s, i) => s + cent(i.valor_bruto), 0);
  const desc = its.reduce((s, i) => s + cent(i.valor_desconto || 0), 0);
  const venda = (await api("GET", "/vendas-salao")).corpo.find(x => x._id === vendaParcial._id);
  ok(its.length === 2 && its.some(i => /coca/i.test(i.descricao)), `a Coca da cortesia está na nota (${its.map(i => i.descricao).join(", ")})`);
  ok(bruto - desc === cent(venda.total), `itens R$ ${bruto / 100} - desconto R$ ${desc / 100} = total da venda R$ ${venda.total}`);
  ok(desc === cent(venda.cortesia) + cent(venda.desconto), `o desconto da nota é cortesia + desconto (R$ ${desc / 100})`);

  const z = await api("POST", "/notas/emitir", { vendaId: vendaToda._id });
  ok(z.status === 400 && /cortesia/i.test(z.corpo.erro), `comanda toda em cortesia não emite: ${z.corpo.erro}`);
}

console.log("\n=== 7) relatório por item ===");
{
  const hoje = new Date(Date.now() - 6 * 3600e3 - 3 * 3600e3).toISOString().slice(0, 10);   // dia do expediente (06h BRT)
  const r = await api("GET", `/relatorio/itens?dia=${hoje}`);
  const coca = (r.corpo.itens || []).find(i => /coca-cola lata/i.test(i.nome));
  // Coca de cortesia: 1 em cada um dos cenários 1, 2, 3 e 4; vendida: 1 no 3
  ok(coca && coca.cortesia === 4 && coca.salao === 1, `Coca: ${coca?.cortesia} de cortesia, ${coca?.salao} vendida (esperado 4 e 1)`);
  ok(coca && coca.salaoValor === COCA.preco, `valor vendido da Coca só do cobrado: R$ ${coca?.salaoValor}`);
  ok(coca && coca.total === coca.salao + coca.cortesia, `total que saiu = vendida + cortesia (${coca?.total})`);
  // Mais a Alcatra do cenário 4
  ok(r.corpo.totais?.cortesia === 5, `totais.cortesia: ${r.corpo.totais?.cortesia} (esperado 5)`);
}

console.log("\n=== 8) fechamento do caixa ===");
{
  const vendas = (await api("GET", "/vendas-salao")).corpo;
  const esperado = r2(vendas.reduce((s, v) => s + (Number(v.cortesia) || 0), 0));
  const totalSalao = r2(vendas.reduce((s, v) => s + (Number(v.total) || 0), 0));
  const r = await api("POST", "/fechamento-dia", { obs: "teste cortesia" });
  ok(r.status === 201 && r.corpo.totalCortesias === esperado, `totalCortesias R$ ${r.corpo.totalCortesias} (esperado ${esperado}) ${r.corpo.erro || ""}`);
  ok(r2(r.corpo.totalSalao) === totalSalao, `o faturamento do salão não conta a cortesia (R$ ${r.corpo.totalSalao})`);
  ok(Object.keys(r.corpo.porPagamento || {}).every(k => ["pix", "cartao", "dinheiro"].includes(k)), "nenhuma forma de pagamento fantasma");
}

console.log(falhas ? `\n${falhas} FALHA(S)\n` : "\nTUDO PASSOU\n");
process.exit(falhas ? 1 : 0);
