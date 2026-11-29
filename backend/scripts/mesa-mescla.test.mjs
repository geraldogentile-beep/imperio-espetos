// Testa a mesclagem de uma mesa quando dois aparelhos mexem nela ao mesmo
// tempo (o servidor responde 409). Sem banco nem React:
//
//   node scripts/mesa-mescla.test.mjs
//
// Motivo (27 e 28/11/2026): "mesas sumindo, pedidos nao aparecendo". No 409 o
// aparelho jogava fora o que tinha lancado e ficava com a versao do servidor;
// a rodada ja tinha saido na cozinha e sumia da conta. Ver mesclarMesa.

import fs from "fs";

const src = fs.readFileSync(new URL("../../painel/src/PainelPedidos.jsx", import.meta.url), "utf8");
const ini = src.indexOf("function chaveItem");
const fim = src.indexOf("// fim mesclarMesa");
if (ini < 0 || fim < 0) throw new Error("mesclarMesa nao encontrada no painel");
const { mesclarMesa } = new Function(src.slice(ini, fim) + "\nreturn { mesclarMesa };")();

let falhas = 0;
const ok = (c, m) => { console.log((c ? "  OK   " : "  FALHA") + "  " + m); if (!c) falhas++; };

const item = (id, nome, qty = 1, preco = 10, extra = {}) => ({ id, nome, qty, preco, ...extra });
const rodada = (id, itens, extra = {}) => ({ id, hora: "2026-11-28T20:00:00.000Z", itens, ...extra });
const comanda = (id, { itens = [], rodadas = [], cliente = "", label } = {}) => ({ id, label: label || `Comanda ${id}`, cliente, itens, rodadas });
const mesa = (subComandas, extra = {}) => ({
  id: 5, status: subComandas.some(s => s.itens.length || s.rodadas.length) ? "ocupada" : "livre",
  garcom: "Rafael", obs: "", abertura: "2026-11-28T19:00:00.000Z", solicitadoPor: null, solicitadoEm: null,
  subComandas, ...extra,
});
const clone = (x) => JSON.parse(JSON.stringify(x));
const rodadasDe = (m, scId = 1) => (m.subComandas.find(s => s.id === scId)?.rodadas || []).map(r => r.id);
const qtd = (m, itemId, scId = 1) => (m.subComandas.find(s => s.id === scId)?.itens || []).filter(i => i.id === itemId).reduce((s, i) => s + i.qty, 0);
const totalLancado = (m) => m.subComandas.reduce((s, sc) => s + [...sc.itens, ...sc.rodadas.flatMap(r => r.itens)].reduce((a, i) => a + i.qty * i.preco, 0), 0);

console.log("\n=== o caso de 27/11: cada aparelho mandou uma rodada para a cozinha ===");
{
  const base = mesa([comanda(1, { rodadas: [rodada("r1", [item(1, "Alcatra", 2)])] })]);
  const local = clone(base); local.subComandas[0].rodadas.push(rodada("rAqui", [item(40, "Heineken", 2)]));
  const remota = clone(base); remota.subComandas[0].rodadas.push(rodada("rLa", [item(3, "Frango", 1)]));
  const m = mesclarMesa(base, local, remota);
  ok(JSON.stringify(rodadasDe(m)) === JSON.stringify(["r1", "rLa", "rAqui"]), `as tres rodadas ficam na conta: ${rodadasDe(m).join(", ")}`);
  ok(totalLancado(m) === 20 + 10 + 20, `total R$ ${totalLancado(m)} (antes a rodada daqui sumia)`);
}

console.log("\n=== a resposta do envio se perdeu, mas o servidor gravou (eco) ===");
{
  const base = mesa([comanda(1, { rodadas: [rodada("r1", [item(1, "Alcatra", 1)])] })]);
  const local = clone(base);
  local.subComandas[0].rodadas.push(rodada("r2", [item(3, "Frango", 2)]));
  local.subComandas[0].itens = [item(7, "Coca", 1)];
  const remota = clone(local);   // o servidor ja tem exatamente o que esta aqui
  const m = mesclarMesa(base, local, remota);
  ok(JSON.stringify(m) === JSON.stringify(remota), "nada duplica: o resultado e a propria versao do servidor");
}

console.log("\n=== itens pendentes (ainda nao enviados) ===");
{
  const base = mesa([comanda(1, { itens: [item(1, "Alcatra", 1)] })]);
  const local = clone(base); local.subComandas[0].itens = [item(1, "Alcatra", 2), item(7, "Coca", 1)];
  const remota = clone(base); remota.subComandas[0].itens = [item(1, "Alcatra", 1), item(3, "Frango", 1)];
  const m = mesclarMesa(base, local, remota);
  ok(qtd(m, 1) === 2 && qtd(m, 7) === 1 && qtd(m, 3) === 1, `fica o que cada um lancou: Alcatra ${qtd(m, 1)}, Coca ${qtd(m, 7)}, Frango ${qtd(m, 3)}`);

  // Os dois somaram Alcatra na mesma linha
  const l2 = clone(base); l2.subComandas[0].itens = [item(1, "Alcatra", 2)];
  const r2 = clone(base); r2.subComandas[0].itens = [item(1, "Alcatra", 3)];
  const m2 = mesclarMesa(base, l2, r2);
  ok(qtd(m2, 1) === 4, `+1 aqui e +2 la na mesma linha = 4 (${qtd(m2, 1)})`);

  // Aqui tirou um item que ninguem mexeu la
  const l3 = clone(base); l3.subComandas[0].itens = [];
  const r3 = clone(base); r3.subComandas[0].rodadas = [rodada("rx", [item(3, "Frango", 1)])];
  const m3 = mesclarMesa(base, l3, r3);
  ok(qtd(m3, 1) === 0 && rodadasDe(m3).includes("rx"), "item tirado aqui sai, e a rodada de la fica");
}

console.log("\n=== aqui mandou o pendente para a cozinha; la lancou mais um ===");
{
  const base = mesa([comanda(1, { itens: [item(1, "Alcatra", 2)] })]);
  const local = clone(base);
  local.subComandas[0].rodadas = [rodada("rAqui", [item(1, "Alcatra", 2)])];
  local.subComandas[0].itens = [];
  const remota = clone(base); remota.subComandas[0].itens = [item(1, "Alcatra", 3)];
  const m = mesclarMesa(base, local, remota);
  ok(rodadasDe(m).includes("rAqui"), "a rodada daqui fica");
  ok(qtd(m, 1) === 1, `sobra pendente so o 1 que foi lancado la (${qtd(m, 1)}) — total 3 Alcatra, nao 5`);
}

console.log("\n=== o mesmo pendente mandado a cozinha nos dois aparelhos ===");
{
  const base = mesa([comanda(1, { itens: [item(1, "Alcatra", 2)] })]);
  const local = clone(base);
  local.subComandas[0].rodadas = [rodada("rAqui", [item(1, "Alcatra", 2)])]; local.subComandas[0].itens = [];
  const remota = clone(base);
  remota.subComandas[0].rodadas = [rodada("rLa", [item(1, "Alcatra", 2)])]; remota.subComandas[0].itens = [];
  const m = mesclarMesa(base, local, remota);
  ok(rodadasDe(m).length === 1 && totalLancado(m) === 20, `vira uma rodada so (R$ ${totalLancado(m)}), a conta nao cobra duas vezes`);
}

console.log("\n=== a comanda foi paga em outro aparelho enquanto aqui se lancava mais ===");
{
  const base = mesa([comanda(1, { rodadas: [rodada("r1", [item(1, "Alcatra", 2)])] })]);
  const local = clone(base); local.subComandas[0].rodadas.push(rodada("rDepois", [item(45, "Chopp", 1)]));
  const remota = mesa([comanda(1)], { status: "livre", garcom: "", abertura: null });   // o caixa fechou a conta
  const m = mesclarMesa(base, local, remota);
  ok(JSON.stringify(rodadasDe(m)) === JSON.stringify(["rDepois"]), `volta so o chopp lancado depois: ${rodadasDe(m).join(", ")}`);
  ok(!rodadasDe(m).includes("r1"), "a rodada ja paga nao volta (nao cobra de novo)");
  ok(m.status === "ocupada" && !!m.abertura, `a mesa fica ocupada de novo (${m.status})`);
}

console.log("\n=== comanda nova ===");
{
  const base = mesa([comanda(1, { rodadas: [rodada("r1", [item(1, "Alcatra", 1)])] })]);
  const local = clone(base); local.subComandas.push(comanda(2, { cliente: "Ana", rodadas: [rodada("rAna", [item(3, "Frango", 1)])] }));
  const remota = clone(base); remota.subComandas.push(comanda(2, { cliente: "Bruno", rodadas: [rodada("rBruno", [item(7, "Coca", 1)])] }));
  const m = mesclarMesa(base, local, remota);
  const nomes = m.subComandas.map(s => `${s.label}:${s.cliente}`);
  ok(m.subComandas.length === 3, `Ana e Bruno ficam em comandas separadas: ${nomes.join(" | ")}`);
  ok(new Set(m.subComandas.map(s => s.id)).size === 3, "sem numero repetido");
  ok(m.subComandas.find(s => s.cliente === "Ana")?.rodadas[0]?.id === "rAna", "o pedido da Ana continua com a Ana");

  const l2 = clone(base); l2.subComandas.push(comanda(2, { rodadas: [rodada("rx", [item(3, "Frango", 1)])] }));
  const r2 = clone(base);
  const m2 = mesclarMesa(base, l2, r2);
  ok(m2.subComandas.length === 2 && rodadasDe(m2, 2).includes("rx"), "comanda criada so aqui entra");
}

console.log("\n=== campos da mesa ===");
{
  const base = mesa([comanda(1, { rodadas: [rodada("r1", [item(1, "Alcatra", 1)])] })]);
  const local = clone(base); local.obs = "sem cebola";
  const remota = clone(base); remota.status = "conta"; remota.solicitadoPor = "Rafael";
  const m = mesclarMesa(base, local, remota);
  ok(m.obs === "sem cebola" && m.status === "conta" && m.solicitadoPor === "Rafael", `obs daqui e "pediu a conta" de la ficam (${m.status}, ${m.obs})`);
}

console.log("\n=== mesa que nunca tinha ido ao servidor (sem base) ===");
{
  const local = mesa([comanda(1, { itens: [item(1, "Alcatra", 1)], rodadas: [rodada("rAqui", [item(3, "Frango", 1)])] })]);
  const remota = mesa([comanda(1, { rodadas: [rodada("rLa", [item(7, "Coca", 1)])] })]);
  const m = mesclarMesa(undefined, local, remota);
  ok(rodadasDe(m).length === 2 && qtd(m, 1) === 1, `junta tudo: rodadas ${rodadasDe(m).join(", ")} + Alcatra pendente`);
}

console.log("\n=== rodada editada (adm corrigiu) ===");
{
  const base = mesa([comanda(1, { rodadas: [rodada("r1", [item(1, "Alcatra", 2)]), rodada("r2", [item(3, "Frango", 1)])] })]);
  const local = clone(base); local.subComandas[0].rodadas[0].itens[0].qty = 1;   // tirou um aqui
  const remota = clone(base); remota.subComandas[0].rodadas.push(rodada("r3", [item(7, "Coca", 1)]));
  const m = mesclarMesa(base, local, remota);
  const r1 = m.subComandas[0].rodadas.find(r => r.id === "r1");
  ok(r1.itens[0].qty === 1 && rodadasDe(m).includes("r3"), "a correcao daqui e a rodada nova de la ficam");

  const l2 = clone(base); l2.subComandas[0].rodadas = l2.subComandas[0].rodadas.filter(r => r.id !== "r2");   // apagou aqui
  const m2 = mesclarMesa(base, l2, clone(base));
  ok(!rodadasDe(m2).includes("r2"), "rodada apagada aqui sai");
}

console.log("\n=== mesa especial (Caixa Direto) continua especial ===");
{
  const base = { ...mesa([comanda(1)]), id: 902, tipo: "caixa_direto", nome: "Caixa Direto", icon: "🛒" };
  const local = clone(base); local.subComandas[0].rodadas = [rodada("r1", [item(1, "Alcatra", 1)])];
  const remota = clone(base); delete remota.tipo; delete remota.nome; delete remota.icon;
  const m = mesclarMesa(base, local, remota);
  ok(m.id === 902 && m.tipo === "caixa_direto", `id ${m.id}, tipo ${m.tipo}`);
}

console.log(falhas ? `\n${falhas} FALHA(S)` : "\nTUDO PASSOU");
process.exit(falhas ? 1 : 0);
