// Confere que a sugestão automática de classificação fiscal reproduz o
// cadastro do cardápio, item por item, e que o "Preencher" nunca mexe em
// item que já tem código. Sem banco nem servidor:
//
//   node scripts/fiscal-sugestoes.test.mjs
//
// Motivo (01/12/2026): a tela Config -> Classificação fiscal mostrava as
// sugestões antigas (sucos e trufa em 5101, água com ST...), e "Refazer todos"
// apagaria os códigos conferidos pela contadora (27/11) e pela pesquisa no
// RICMS/PR (01/12). O gabarito abaixo é o cadastro de produção de 01/12/2026.

import fs from "fs";

const src = fs.readFileSync(new URL("../server.js", import.meta.url), "utf8");
function trecho(inicio, fimMarca) {
  const i = src.indexOf(inicio);
  const f = src.indexOf(fimMarca, i);
  if (i < 0 || f < 0) throw new Error("trecho nao encontrado: " + inicio);
  return src.slice(i, f + fimMarca.length);
}
const codigo = [
  trecho("function normalizarTexto(t) {", "\n}\n"),
  trecho("function ehTaxaDeEntrega(it) {", "\n}\n"),
  trecho("const CONFIANCA = {", "// fim sugerirFiscal"),
  "const soDigitos = (v) => String(v || \"\").replace(/\\D/g, \"\");",
  trecho("function fiscalIgual(a, b) {", "\n}\n"),
].join("\n");
const CARDAPIO = [];
const { sugerirFiscal, fiscalIgual } = new Function("CARDAPIO", codigo + "\nreturn { sugerirFiscal, fiscalIgual };")(CARDAPIO);

let falhas = 0;
const ok = (c, m) => { console.log((c ? "  OK   " : "  FALHA") + "  " + m); if (!c) falhas++; };

// [id, categoria, nome, ncm, cfop, csosn, cest] — cadastro de produção, 01/12/2026
const GABARITO = [
  [1, "Tradicionais", "Alcatra", "16025000", "5101", "102", ""],
  [2, "Tradicionais", "Alcatra com Legumes", "16025000", "5101", "102", ""],
  [3, "Tradicionais", "Frango", "16023290", "5101", "102", ""],
  [5, "Tradicionais", "Tulipa na mostarda", "02071413", "5101", "102", ""],
  [7, "Tradicionais", "Coraçãozinho de frango", "02071433", "5101", "102", ""],
  [8, "Tradicionais", "Panceta suína", "16024900", "5101", "102", ""],
  [9, "Tradicionais", "Pão de alho", "19059090", "5101", "102", ""],
  [10, "Especiais", "Picanha Meia Lua", "16025000", "5101", "102", ""],
  [11, "Especiais", "Cordeiro", "16029000", "5101", "102", ""],
  [12, "Especiais", "Kafta com queijo", "16025000", "5101", "102", ""],
  [13, "Especiais", "Medalhão frango", "16023290", "5101", "102", ""],
  [14, "Especiais", "Medalhão mignon", "16025000", "5101", "102", ""],
  [16, "Especiais", "Queijo coalho", "04061010", "5101", "102", ""],
  [17, "Doces", "Romeu e Julieta", "21069090", "5101", "102", ""],
  [21, "Acompanhamentos", "Vinagrete", "21069090", "5101", "102", ""],
  [22, "Acompanhamentos", "Farofa", "21069090", "5101", "102", ""],
  [23, "Acompanhamentos", "Molho da Casa", "21069090", "5101", "102", ""],
  [24, "Água", "Água com gás", "22011000", "5102", "102", ""],
  [25, "Água", "Água sem gás", "22011000", "5102", "102", ""],
  [28, "Suco", "Suco 1.700ml", "22029900", "5405", "500", "1711200"],
  [29, "Refrigerantes", "Coca-Cola 2L", "22021000", "5405", "500", "0301001"],
  [30, "Refrigerantes", "Coca-Cola Zero 2L", "22021000", "5405", "500", "0301001"],
  [32, "Refrigerantes", "Coca-Cola 1L Vidro", "22021000", "5405", "500", "0301001"],
  [33, "Refrigerantes", "Coca-Cola Lata", "22021000", "5405", "500", "0301002"],
  [34, "Refrigerantes", "Coca-Cola Zero Lata", "22021000", "5405", "500", "0301002"],
  [35, "Refrigerantes", "Sprite Lata", "22021000", "5405", "500", "0301002"],
  [36, "Refrigerantes", "Guaraná Antarctica Lata", "22021000", "5405", "500", "0301002"],
  [37, "Refrigerantes", "Fanta Laranja Lata", "22021000", "5405", "500", "0301002"],
  [38, "Refrigerantes", "Fanta Uva Lata", "22021000", "5405", "500", "0301002"],
  [39, "Cervejas", "Sol Long Neck", "22030000", "5405", "500", "0302101"],
  [40, "Cervejas", "Heineken Long Neck", "22030000", "5405", "500", "0302101"],
  [41, "Cervejas", "Heineken Zero Lata", "22029100", "5405", "500", "0302203"],
  [42, "Cervejas", "Brahma Lata", "22030000", "5405", "500", "0302103"],
  [43, "Cervejas", "Skol Lata", "22030000", "5405", "500", "0302103"],
  [44, "Cervejas", "Amstel Lata", "22030000", "5405", "500", "0302103"],
  [45, "Cervejas", "Chopp Pilsen", "22030000", "5405", "500", "0302104"],
  [46, "Cervejas", "Chopp Vinho", "22030000", "5405", "500", "0302300"],
  [47, "Energético", "Monster", "22029900", "5405", "500", "0301300"],
  [48, "Acompanhamentos", "Porção de arroz", "10063021", "5101", "102", ""],
  [49, "Acompanhamentos", "Porção de feijão", "20055100", "5101", "102", ""],
  [50, "Acompanhamentos", "Mandioca", "07108000", "5101", "102", ""],
  [51, "Tradicionais", "Sambiquira", "16023290", "5101", "102", ""],
  [52, "Especiais", "Alcatra com queijo", "16025000", "5101", "102", ""],
  [53, "Especiais", "Mignon com calabresa", "16025000", "5101", "102", ""],
  [54, "Doces", "Queijo com doce de leite", "04069030", "5101", "102", ""],
  [55, "Refrigerantes", "Coca-Cola 600ml", "22021000", "5405", "500", "0301001"],
  [56, "Refrigerantes", "Coca-Cola Zero 600ml", "22021000", "5405", "500", "0301001"],
  [57, "Refrigerantes", "Guaraná Antarctica 600ml", "22021000", "5405", "500", "0301001"],
  [58, "Refrigerantes", "Guaraná Antarctica Zero 600ml", "22021000", "5405", "500", "0301001"],
  [59, "Suco", "Suco de Uva 200ml", "2202.99.00", "5405", "500", "1711200"],
  [60, "Suco", "Suco de Laranja 200ml", "2202.99.00", "5405", "500", "1711200"],
  [61, "Suco", "Suco de Uva 900ml", "2202.99.00", "5405", "500", "1711200"],
  [62, "Suco", "Suco de Laranja 900ml", "2202.99.00", "5405", "500", "1711200"],
  [63, "Cervejas", "Michelob Ultra", "22030000", "5405", "500", "0302101"],
  [64, "Cervejas", "Ice Smirnoff", "22089000", "5405", "500", "0200300"],
  [65, "Guloseimas", "Pão de mel", "19052090", "5102", "102", ""],
  [66, "Guloseimas", "Trufa", "18069000", "5405", "500", "1700900"],
  [67, "Guloseimas", "Trident", "21069050", "5102", "102", ""],
  [68, "Guloseimas", "Halls", "17049020", "5102", "102", ""],
  [69, "Guloseimas", "Mentos", "17049020", "5102", "102", ""],
  [70, "Refeições", "Jantinha Imperial", "21069090", "5101", "102", ""],
  [71, "Refeições", "Lanche Imperial", "21069090", "5101", "102", ""],
  [72, "Guloseimas", "Bala Fini", "17049020", "5102", "102", ""],
  [77, "Cervejas", "Antarctica", "22030000", "5405", "500", "0302103"],
  [78, "Cervejas", "Heineken Zero Long Neck", "22029100", "5405", "500", "0302201"],
];
for (const [id, categoria, nome, ncm, cfop, csosn, cest] of GABARITO) {
  CARDAPIO.push({ id, categoria, nome, fiscal: { ncm, cfop, csosn, cest, origem: "0", unidade: "UN" } });
}
CARDAPIO.push({ id: 73, categoria: "ENTREGA", nome: "TAXA ", fiscal: {} });

console.log("\n=== a regra reproduz o cadastro de cada produto ===");
let iguais = 0;
for (const item of CARDAPIO.filter(i => i.id !== 73)) {
  const s = sugerirFiscal(item);
  const igual = fiscalIgual(item.fiscal, s.fiscal);
  if (igual) iguais++;
  else ok(false, `${item.nome}: cadastro ${JSON.stringify(item.fiscal)} x regra ${JSON.stringify(s.fiscal)}`);
}
ok(iguais === GABARITO.length, `${iguais} de ${GABARITO.length} produtos com a mesma classificação do cadastro`);

console.log("\n=== a taxa de entrega não recebe código ===");
{
  const s = sugerirFiscal(CARDAPIO.find(i => i.id === 73));
  ok(s.taxa === true && s.fiscal === null, "TAXA (ENTREGA) sai como taxa, sem sugestão de código");
}

console.log("\n=== itens novos caem na regra certa ===");
const novo = (nome, categoria) => sugerirFiscal({ id: 999, nome, categoria }).fiscal;
{
  const agua = novo("Água com gás 1,5L", "Água");
  ok(agua.cfop === "5102" && agua.csosn === "102" && !agua.cest, "água nova: revenda sem ST, sem CEST");
  const trufa = novo("Trufa de maracujá", "Guloseimas");
  ok(trufa.cfop === "5405" && trufa.csosn === "500" && trufa.cest === "1700900", "trufa nova: ST com CEST 17.009.00");
  const suco = novo("Suco de Pêssego 1L", "Suco");
  ok(suco.cfop === "5405" && suco.cest === "1711200", "suco pronto novo: ST com CEST 17.112.00 (não mais 5101)");
  const paoMel = novo("Pão de mel recheado", "Guloseimas");
  ok(paoMel.ncm === "19052090" && paoMel.cfop === "5102", "pão de mel: 1905.20.90 revenda, e não o pão de alho da casa");
  const paoAlho = novo("Pão de alho com queijo", "Tradicionais");
  ok(paoAlho.ncm === "19059090" && paoAlho.cfop === "5101", "pão de alho continua produção própria 1905.90.90");
  const zeroLata = novo("Amstel Zero Lata", "Cervejas");
  ok(zeroLata.ncm === "22029100" && zeroLata.cest === "0302203", "cerveja zero em lata: 03.022.03");
  const zeroLn = novo("Corona Zero Long Neck", "Cervejas");
  ok(zeroLn.cest === "0302201", "cerveja zero long neck: 03.022.01");
  const lata = novo("Itaipava Lata", "Cervejas");
  ok(lata.cest === "0302103", "cerveja em lata: 03.021.03");
  const refriZero = novo("Fanta Laranja Zero Lata", "Refrigerantes");
  ok(refriZero.ncm === "22021000" && refriZero.cest === "0301002", "refrigerante zero em lata: 2202.10.00 e 03.010.02, como o cadastro");
  const coracao = novo("Coração de frango", "Tradicionais");
  ok(coracao.ncm === "02071433", "coração de frango usa o NCM do coraçãozinho, não o do frango");
  const chocolateCasa = novo("Espeto de morango com chocolate", "Doces");
  ok(chocolateCasa.cfop === "5101", "doce feito na casa com chocolate continua produção própria (não vira trufa com ST)");
  const halls = novo("Halls Extra Forte", "Guloseimas");
  ok(halls.ncm === "17049020" && halls.cfop === "5102", "bala: 1704.90.20 revenda");
}

console.log("\n=== a rota de aplicar nunca sobrescreve nem dá código à taxa ===");
{
  const rota = trecho("app.post(\"/fiscal/sugestoes/aplicar\"", "\n});\n");
  ok(/if \(sobrescrever\) \{\s*return res\.status\(400\)/.test(rota), "sobrescrever (Refazer todos) é recusado com 400");
  ok(/if \(s\.taxa \|\| temFiscalPreenchido\(item\.fiscal\)\) \{ ignorados\.push/.test(rota), "item com código ou taxa fica de fora");
  ok(!/sobrescrever \|\|/.test(rota), "os padrões da config só são preenchidos se estiverem vazios");
}

console.log(falhas ? `\n${falhas} FALHA(S)` : "\nTUDO PASSOU");
process.exit(falhas ? 1 : 0);
