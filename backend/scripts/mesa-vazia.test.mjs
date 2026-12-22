// Mesa que ficou sem nada para cobrar volta a ficar livre.
//
// Roda sem servidor: node scripts/mesa-vazia.test.mjs
//
// Motivo (auditoria de 21/12/2026): em 19/12 o adm teve que liberar 4 mesas
// "Ocupada R$ 0,00" com o motivo "MESA PAGA". Fechar ficava desligado e o
// garçom não tinha como soltar. Causas:
//   - o dono esvazia uma rodada pelo ✏️: ela fica gravada com itens: [] (é
//     por ela que o estoque volta) e contava como "tem rodada";
//   - "🔔 Chamar" e depois "Cancelar" numa mesa vazia deixava "ocupada";
//   - pagamento parcial que quitava tudo deixava a mesa ocupada e vazia.

import fs from "node:fs";
import { aplicarPagamentoNaMesa } from "../salao/fechamento.js";

let falhas = 0;
const ok = (c, m) => { console.log((c ? "  OK   " : "  FALHA") + "  " + m); if (!c) falhas++; };

const picanha = { id: 1, nome: "Picanha", preco: 14 };
const rodada = (itens, id = "r" + Math.random()) => ({ id, hora: "t", itens });
const mesa = (subComandas, extra = {}) => ({ id: 9, status: "ocupada", garcom: "Rafael", obs: "", abertura: "a", solicitadoPor: null, solicitadoEm: null, subComandas, ...extra });

console.log("\n=== servidor: pagamento da comanda ou parcial ===");
{
  // Comanda 2 só com a rodada que o dono esvaziou
  const m = mesa([
    { id: 1, label: "Comanda 1", itens: [], rodadas: [rodada([{ ...picanha, qty: 1 }])] },
    { id: 2, label: "Comanda 2", itens: [], rodadas: [rodada([])] },
  ]);
  const r = aplicarPagamentoNaMesa(m, { modo: "comanda", scIds: [1] }, [{ ...picanha, qty: 1 }]);
  ok(r.status === "livre" && r.abertura === null && !r.garcom, `pagou a comanda 1 e a 2 só tinha rodada vazia: mesa livre (${r.status})`);

  const p = mesa([{ id: 1, label: "Comanda 1", itens: [{ ...picanha, qty: 1 }], rodadas: [rodada([{ ...picanha, qty: 2 }])] }], { status: "conta" });
  const tudo = aplicarPagamentoNaMesa(p, { modo: "parcial", scIds: [1] }, [{ ...picanha, qty: 3 }]);
  ok(tudo.status === "livre" && tudo.subComandas.length === 1 && !tudo.subComandas[0].rodadas.length, `parcial que pagou tudo: mesa livre e limpa (${tudo.status})`);

  const parte = aplicarPagamentoNaMesa(p, { modo: "parcial", scIds: [1] }, [{ ...picanha, qty: 1 }]);
  ok(parte.status === "conta" && parte.subComandas[0].rodadas.length === 1, "parcial que deixou item mantém a mesa como estava");
}

console.log("\n=== painel: regra da mesa vazia (a mesma do mesclarMesa) ===");
{
  const src = fs.readFileSync(new URL("../../painel/src/PainelPedidos.jsx", import.meta.url), "utf8");
  const ini = src.indexOf("function chaveItem");
  const fim = src.indexOf("// fim mesclarMesa");
  const { soltarMesaVazia, mesaSemNada, mesclarMesa } = new Function(src.slice(ini, fim) + "\nreturn { soltarMesaVazia, mesaSemNada, mesclarMesa };")();

  const esvaziada = mesa([{ id: 1, label: "Comanda 1", itens: [], rodadas: [rodada([], "x1"), rodada([], "x2")] }]);
  ok(mesaSemNada(esvaziada), "duas rodadas esvaziadas pelo ✏️ não são consumo");
  const solta = soltarMesaVazia(esvaziada);
  ok(solta.status === "livre" && solta.abertura === null && solta.garcom === "", "mesa ocupada só com rodada vazia fica livre");
  ok(solta.subComandas[0].rodadas.length === 2, "as rodadas continuam gravadas (o estoque volta por elas)");

  ok(soltarMesaVazia({ ...esvaziada, status: "conta" }).status === "livre", "conta pedida sem nada também solta");
  ok(soltarMesaVazia({ ...esvaziada, status: "chamando" }).status === "chamando", "cliente chamando continua chamando");

  // "Chamar" e depois "Cancelar" numa mesa livre: o botão grava "ocupada"
  const cancelou = soltarMesaVazia(mesa([{ id: 1, label: "Comanda 1", itens: [], rodadas: [] }]));
  ok(cancelou.status === "livre", "Chamar → Cancelar numa mesa vazia volta a livre");

  const comItem = mesa([{ id: 1, label: "Comanda 1", itens: [], rodadas: [rodada([]), rodada([{ ...picanha, qty: 1 }])] }]);
  ok(soltarMesaVazia(comItem).status === "ocupada", "com item lançado continua ocupada");
  const pendente = mesa([{ id: 1, label: "Comanda 1", itens: [{ ...picanha, qty: 1 }], rodadas: [] }]);
  ok(soltarMesaVazia(pendente).status === "ocupada", "com item ainda não enviado continua ocupada");

  // Conflito entre aparelhos que termina sem nada para cobrar
  const base = mesa([{ id: 1, label: "Comanda 1", itens: [], rodadas: [rodada([{ ...picanha, qty: 1 }], "k1")] }]);
  const local = mesa([{ id: 1, label: "Comanda 1", itens: [], rodadas: [{ ...rodada([], "k1"), editadoEm: "e" }] }]);
  const remota = { ...base, obs: "janela" };
  const junta = mesclarMesa(base, local, remota);
  ok(junta.status === "livre" && junta.obs === "janela", `mescla que fica sem nada para cobrar sai livre (${junta.status})`);
}

console.log(falhas === 0 ? "\nTUDO PASSOU\n" : `\n${falhas} FALHA(S)\n`);
process.exit(falhas === 0 ? 0 : 1);
