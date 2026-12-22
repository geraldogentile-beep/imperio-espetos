// Testa a troca do PIN do adm e do salão contra os PINs dos garçons.
//
// Precisa de MongoDB. Roda assim, dentro de backend/:
//   TESTE_URL=http://localhost:3995 node scripts/pin-em-uso.test.mjs
//
// Motivo (auditoria de 21/12/2026): o PUT /auth/pins aceitava para o adm o
// PIN próprio de um garçom. Como o login confere o PIN do adm primeiro, esse
// garçom passava a entrar como dono e via o faturamento. Agora o servidor só
// diz que o PIN já está sendo utilizado e pede outro (sem dizer de quem é).

import "dotenv/config";

const BASE = process.env.TESTE_URL || "http://localhost:3000";
const PIN_DONO = process.env.TESTE_PIN || "9999";
const PIN_SALAO = process.env.TESTE_PIN_GARCOM || "5678";
const PIN_DO_GARCOM = "4321";
const PIN_LIVRE = "1357";
const MENSAGEM = "Esse PIN já está sendo utilizado. Escolha outro.";

let falhas = 0;
const ok = (c, m) => { console.log((c ? "  OK   " : "  FALHA") + "  " + m); if (!c) falhas++; };

const login = async (pin) => {
  const r = await fetch(`${BASE}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin }) });
  return { status: r.status, corpo: await r.json().catch(() => ({})) };
};
const tDono = (await login(PIN_DONO)).corpo.token;
if (!tDono) throw new Error("login do adm falhou");
const dono = async (metodo, rota, corpo) => {
  const r = await fetch(BASE + rota, { method: metodo, headers: { "Content-Type": "application/json", Authorization: "Bearer " + tDono }, body: corpo ? JSON.stringify(corpo) : undefined });
  return { status: r.status, corpo: await r.json().catch(() => ({})) };
};

console.log(`\nServidor: ${BASE}\n`);

const g = await dono("POST", "/garcons", { nome: "Teste PIN", pin: PIN_DO_GARCOM });
if (g.status !== 200 && g.status !== 201) throw new Error(`não criou o garçom: ${g.status} ${JSON.stringify(g.corpo)}`);
const idGarcom = g.corpo._id;

try {
  console.log("=== PIN de garçom não vira PIN do adm nem do salão ===");
  let r = await dono("PUT", "/auth/pins", { dono: PIN_DO_GARCOM });
  ok(r.status === 400 && r.corpo.erro === MENSAGEM, `adm com o PIN do garçom é recusado (${r.status}: ${r.corpo.erro})`);
  ok(!/Teste PIN/.test(r.corpo.erro || ""), "a mensagem não diz de quem é o PIN");
  r = await dono("PUT", "/auth/pins", { garcom: PIN_DO_GARCOM });
  ok(r.status === 400 && r.corpo.erro === MENSAGEM, `salão com o PIN do garçom é recusado (${r.status})`);

  const l = await login(PIN_DO_GARCOM);
  ok(l.status === 200 && l.corpo.role === "garcom" && l.corpo.nome === "Teste PIN", `o garçom continua entrando como ele mesmo (${l.corpo.role} ${l.corpo.nome || ""})`);
  ok((await login(PIN_DONO)).corpo.role === "dono", "o PIN do adm não mudou");

  console.log("\n=== garçom desativado também segura o PIN (ao reativar, voltaria a valer) ===");
  await dono("PUT", "/garcons/" + idGarcom, { ativo: false });
  r = await dono("PUT", "/auth/pins", { dono: PIN_DO_GARCOM });
  ok(r.status === 400 && r.corpo.erro === MENSAGEM, `recusado com o garçom desativado (${r.status})`);

  console.log("\n=== adm e salão iguais: mesma mensagem ===");
  r = await dono("PUT", "/auth/pins", { dono: PIN_SALAO });
  ok(r.status === 400 && r.corpo.erro === MENSAGEM, `adm com o PIN do salão é recusado (${r.status}: ${r.corpo.erro})`);

  console.log("\n=== PIN livre continua funcionando ===");
  r = await dono("PUT", "/auth/pins", { dono: PIN_LIVRE });
  ok(r.status === 200, `adm troca para um PIN livre (${r.status})`);
  ok((await login(PIN_LIVRE)).corpo.role === "dono", "entra como adm com o PIN novo");
} finally {
  // Deixa como estava
  await dono("PUT", "/auth/pins", { dono: PIN_DONO });
  await dono("DELETE", "/garcons/" + idGarcom);
}
ok((await login(PIN_DONO)).corpo.role === "dono", "PIN do adm restaurado");

console.log(falhas === 0 ? "\nTUDO PASSOU\n" : `\n${falhas} FALHA(S)\n`);
process.exit(falhas === 0 ? 0 : 1);
