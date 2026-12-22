// ============================================================
// IMPÉRIO DOS ESPETOS — Backend v5
// WhatsApp via Baileys direto (sem Evolution API)
// ============================================================
import 'dotenv/config';

import express from "express";
import fetch from "node-fetch";
import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } from "@whiskeysockets/baileys";
import * as focus from "./fiscal/focusnfe.js";
import * as sefapr from "./fiscal/sefapr.js";
import { aplicarPagamentoNaMesa, mesaZeradaServidor } from "./salao/fechamento.js";
import { transferirMesa } from "./salao/transferencia.js";
import { decidirVirada, temItensNaMesa } from "./salao/virada.js";
import { ehMontado, opcoesMontado, lerItemMontado, textoMontado } from "./cardapio/montado.js";
import { EQUIPE_PADRAO, calcularConsumo, valorEfetivo } from "./salao/equipe.js";
import { validarProducao, custoDaProducao, resumoProducoes, unidadeDe } from "./estoque/producao.js";
import { mapaDaBaixa, rodadasComId, diferencaMapas, itensSemBaixa, tetoDoFechamento } from "./estoque/baixa.js";
import { Boom } from "@hapi/boom";
import pino from "pino";
import qrcode from "qrcode";
import fs from "fs";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import forge from "node-forge";
import helmet from "helmet";
import rateLimit from "express-rate-limit";

const app = express();

// O Node fica atras do Nginx, entao todo request chega de 127.0.0.1. Sem isso
// o express-rate-limit conta o predio inteiro como um usuario so e derruba o
// caixa com "muitas tentativas". O valor 1 = confia em UM salto de proxy
// (o Nginx); "true" confiaria na cadeia inteira e deixaria qualquer um forjar
// o X-Forwarded-For para escapar do limite.
app.set("trust proxy", 1);

// ── SEGURANÇA ────────────────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));

// CORS restrito a domínios conhecidos
app.use((req, res, next) => {
  const allowedOrigins = [
    ENV.FRONTEND_URL,
    "http://localhost:5173",
    "http://localhost:3000",
  ].filter(Boolean);
  const origin = req.headers.origin;
  // Em dev, aceita qualquer localhost (5173, 5174, 5175...)
  const isLocalhostDev = process.env.NODE_ENV !== "production" && origin && /^http:\/\/localhost:\d+$/.test(origin);
  if (origin && (allowedOrigins.includes(origin) || isLocalhostDev)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Rate limiting geral
// IMPORTANTE: o painel faz polling a cada 8s com 7 requests simultâneas
// = ~50 req/min por usuário. Múltiplos usuários (dono + caixa + garçons)
// podem facilmente passar de 200 req/min. Por isso o limite precisa ser alto.
// 5000/15min ≈ 333/min = suporta confortavelmente 6+ usuários simultâneos.
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5000,
  message: { erro: "Muitas requisições. Aguarde alguns minutos." },
  standardHeaders: true,
  legacyHeaders: false,
  // /health não conta (usado por monitoring externo)
  skip: (req) => req.path === "/health",
});
app.use(limiter);

// Rate limiting específico para login (anti brute-force)
// 10 PINs errados em 15 min, por endereço, e SÓ falhas contam. Com 100 dava
// para testar os 10 mil PINs em um dia. Os aparelhos da casa saem pelo mesmo
// endereço (o Wi-Fi), então o limite é da casa toda: quem já está logado
// continua trabalhando, só novos logins esperam.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { erro: "Muitas tentativas de PIN errado. Aguarde 15 minutos." },
  skipSuccessfulRequests: true, // logins certos não contam
  standardHeaders: true,
  legacyHeaders: false,
});

// ── JWT AUTH ─────────────────────────────────────────────────
function gerarToken(payload) {
  return jwt.sign(payload, ENV.JWT_SECRET, { expiresIn: "8h" });
}

function authMiddleware(rolesPermitidas = []) {
  return (req, res, next) => {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) return res.status(401).json({ erro: "Token não fornecido" });
    try {
      const decoded = jwt.verify(header.slice(7), ENV.JWT_SECRET);
      req.user = decoded;
      if (rolesPermitidas.length > 0 && !rolesPermitidas.includes(decoded.role)) {
        return res.status(403).json({ erro: "Sem permissão para esta operação" });
      }
      next();
    } catch {
      return res.status(401).json({ erro: "Token inválido ou expirado" });
    }
  };
}

// ── ENV ───────────────────────────────────────────────────────
// ── VALIDAÇÃO DE ENV VARS (obrigatórias em produção) ─────────
function requiredEnv(name) {
  const val = process.env[name];
  if (!val) {
    console.error(`❌ Variável de ambiente ${name} não definida!`);
    process.exit(1);
  }
  return val;
}

const ENV = {
  ANTHROPIC_KEY: process.env.NODE_ENV === "production" ? requiredEnv("ANTHROPIC_KEY") : (process.env.ANTHROPIC_KEY || ""),
  MONGO_URI:     process.env.NODE_ENV === "production" ? requiredEnv("MONGO_URI")     : (process.env.MONGO_URI || ""),
  PORT:          process.env.PORT || 3000,
  JWT_SECRET:    process.env.NODE_ENV === "production" ? requiredEnv("JWT_SECRET")   : (process.env.JWT_SECRET || "imperio-dev-secret-trocar-em-prod"),
  FRONTEND_URL:  process.env.FRONTEND_URL || "http://localhost:5173",
};

// ── MONGODB — SCHEMAS & CONEXÃO ──────────────────────────────
const PedidoSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  cliente: { type: String, required: true },
  telefone: { type: String, required: true },
  endereco: { type: String, required: true },
  itens: { type: Array, required: true },
  subtotal: { type: Number, required: true, min: 0 },
  desconto: { type: Number, default: 0, min: 0 },
  cupom: String,
  total: { type: Number, required: true, min: 0 },
  obs: String,
  tempoPreparo: { type: Number, min: 0 },
  status: { type: String, default: "novo", enum: ["novo", "preparando", "entrega", "entregue", "cancelado"] },
  horario: { type: Date, default: Date.now },
  // Forma de pagamento do delivery. O bot nao pergunta ao cliente; quem marca
  // e o caixa, no cartao do pedido. Sem isso o Pix do delivery ficava fora
  // da soma por forma de pagamento no fechamento.
  pagamento: { type: String, default: "" },   // "", pix, cartao ou dinheiro
  // Cartao: credito ou debito, que vao separados na nota fiscal (contadora,
  // 27/11/2026). Vazio em pedido antigo, de antes da separacao.
  cartao:    { type: String, default: "" },
  // Quando virou "entregue". E isso que decide em que caixa o pedido entra:
  // pedido feito antes do "Fechar caixa" e entregue depois vai para o proximo.
  entregueEm: Date,
  // Estoque já descontado por este pedido (baixa acontece uma vez só)
  estoqueBaixado: { type: Boolean, default: false },
}, { timestamps: true });

const CupomSchema = new mongoose.Schema({
  codigo: { type: String, required: true, unique: true, uppercase: true },
  tipo: { type: String, required: true, enum: ["percentual", "fixo", "frete"] },
  valor: { type: Number, required: true, min: 0 },
  ativo: { type: Boolean, default: true },
  usoMax: Number,
  usoAtual: { type: Number, default: 0, min: 0 },
  validade: Date,
  descricao: String,
});

const AvaliacaoSchema = new mongoose.Schema({
  pedidoId: { type: String, required: true },
  telefone: { type: String, required: true },
  cliente: String,
  nota: { type: Number, required: true, min: 1, max: 5 },
  horario: { type: Date, default: Date.now },
});

const FidelidadeSchema = new mongoose.Schema({
  telefone: { type: String, unique: true },
  pedidosEntregues: { type: Number, default: 0 },
  brindesGanhos: { type: Number, default: 0 },
});

const ConfigSchema = new mongoose.Schema({
  chave: { type: String, unique: true },
  valor: mongoose.Schema.Types.Mixed,
});

const CardapioSchema = new mongoose.Schema({
  id: { type: Number, required: true, unique: true },
  categoria: { type: String, required: true },
  nome: { type: String, required: true },
  preco: { type: Number, required: true, min: 0 },
  tempoPreparo: { type: Number, default: 10, min: 0 },
  ativo: { type: Boolean, default: true },
  obs: String,
  // ── Variações ──
  // Mesmo prato com carnes diferentes muda de preço (Lanche Imperial com
  // kafta e um valor, com picanha e outro). Em vez de virar um item de
  // cardapio para cada carne, o item tem uma lista de opcoes e o preco de
  // cada uma. Vazio = item de preco fixo, como sempre foi.
  variacaoRotulo: { type: String, default: "" },   // "Tipo de carne"
  variacoes: {
    type: [{
      nome:  { type: String, required: true },     // "Picanha"
      preco: { type: Number, required: true, min: 0 },  // preço FINAL, não acréscimo
      _id: false,
    }],
    default: [],
  },
  // ── Lanche montado (base + espetinho) ──
  // O preco do item e so a BASE (pao, molhos, salada); o preco final soma o
  // espeto que o cliente escolher. Assim o lanche acompanha sozinho qualquer
  // mudanca de preco do espeto. Vazio = item comum.
  montarCom:    { type: [String], default: [] },   // categorias de onde vem a escolha
  montarRotulo: { type: String, default: "" },     // "Escolha o espetinho"
  // ── Dados fiscais (NFC-e) ──
  // Quem define esses valores e o CONTADOR. Vazio = usa o padrao da config fiscal.
  fiscal: {
    ncm:     { type: String, default: "" },  // Nomenclatura Comum do Mercosul
    cfop:    { type: String, default: "" },  // Natureza da operacao (producao propria != revenda)
    csosn:   { type: String, default: "" },  // Simples Nacional usa CSOSN (nao CST)
    cest:    { type: String, default: "" },  // So quando ha ICMS-ST
    origem:  { type: String, default: "0" }, // 0 = nacional
    unidade: { type: String, default: "UN" },
  },
});

// ── GASTOS DA LOJA ────────────────────────────────────────────
// Lançamento manual da dona: o que saiu do caixa (mercadoria, gás, energia,
// funcionários...). Entra no relatório do mês ao lado das entradas.
const DespesaSchema = new mongoose.Schema({
  data:      { type: Date, required: true },
  tipo:      { type: String, required: true, trim: true, maxlength: 40 },
  descricao: { type: String, default: "", trim: true, maxlength: 200 },
  valor:     { type: Number, required: true, min: 0.01 },
  forma:     { type: String, default: "", enum: ["", "dinheiro", "pix", "cartao", "boleto", "outro"] },
  // Pago com dinheiro da gaveta: sai do esperado na conferência do caixa
  doCaixa:   { type: Boolean, default: false },
  criadoPor: { type: String, default: "" },
}, { timestamps: true });

// ── CONSUMO DA EQUIPE ─────────────────────────────────────────
// O que os funcionários (e a família) consomem na mesa "Funcionários": sai
// do estoque, mas NÃO é venda — fica fora do faturamento, do caixa, da gaveta
// e da nota. Coleção própria de propósito: nenhum relatório de venda soma isto.
const ConsumoInternoSchema = new mongoose.Schema({
  mesa:       { type: Number, default: 901 },
  subComanda: { type: String, default: "" },
  pessoa:     { type: String, default: "", trim: true, maxlength: 60 },   // quem consumiu (nome da comanda)
  itens:      { type: Array, required: true },                           // cada item leva a sua "nota" (ex.: sem cebola)
  observacao: { type: String, default: "", maxlength: 300 },              // observação geral da mesa na hora de registrar
  // Baixa de pagamento (pedido da Daiane, 22/10/2026): o lançamento continua
  // no relatório, só fica marcado como pago. Pago fica travado (valor,
  // recálculo e desfazer pedem desfazer a baixa antes).
  pagoEm:         { type: Date, default: null },
  formaPagamento: { type: String, default: "" },   // dinheiro | pix | cartao | desconto no salario | outro
  pagoPor:        { type: String, default: "" },
  // Regra da casa (salao/equipe.js): dono paga o custo; funcionário paga o
  // cardápio com R$ 2 de desconto por espeto. Tudo calculado no momento do
  // consumo, para mudança de custo ou de regra não reescrever o passado.
  tipo:          { type: String, default: null },   // "dono" | "funcionario"
  custo:         { type: Number, default: 0 },
  semCusto:      { type: Number, default: 0 },      // partes sem custo cadastrado no estoque
  semCustoItens: { type: [String], default: [] },   // quais (para o relatório dizer o que cadastrar)
  custoSuspeito: { type: Number, default: 0 },      // linhas com custo acima do preço do cardápio
  // "Atualizar pelo custo de hoje" (auditoria de 17/10/2026): guarda o custo
  // com que o lançamento nasceu, para nada se perder
  custoOriginal: { type: Number, default: null },
  recalculadoEm: { type: Date, default: null },
  valorRegra:    { type: Number, default: null },   // o que a regra manda cobrar
  valor:         { type: Number, default: null },   // correção à mão (só funcionário)
  valorCardapio: { type: Number, default: 0 },      // só referência
  data:       { type: Date, default: Date.now },
  criadoPor:  { type: String, default: "" },
}, { timestamps: true });

// ── MOVIMENTOS DO CAIXA ────────────────────────────────────────
// Abertura (fundo de troco), retirada (levar ao banco) e reforço de troco.
// Cada um vale para o período de caixa em que foi lançado (do último
// "Fechar caixa" até o próximo).
const CaixaMovimentoSchema = new mongoose.Schema({
  tipo:      { type: String, required: true, enum: ["abertura", "retirada", "reforco"] },
  valor:     { type: Number, required: true, min: 0 },
  motivo:    { type: String, default: "", trim: true, maxlength: 120 },
  data:      { type: Date, default: Date.now },
  criadoPor: { type: String, default: "" },
}, { timestamps: true });

const VendaSalaoSchema = new mongoose.Schema({
  mesa: { type: Number, required: true, min: 0 },
  // De qual comanda veio. Antes o painel mandava e o schema descartava.
  subComanda: { type: String, default: "" },
  // Cliente pagou so parte da comanda; o resto ficou aberto na mesa
  parcial: { type: Boolean, default: false },
  cliente: String,
  garcom: String,
  garcomId: String,
  itens: { type: Array, required: true },
  total: { type: Number, required: true, min: 0 },
  // ── Desconto ──
  // subtotal = soma dos itens; total = o que o cliente pagou de fato.
  // Venda antiga nao tem subtotal: nesse caso ele e igual ao total.
  subtotal:      { type: Number, default: 0, min: 0 },
  desconto:      { type: Number, default: 0, min: 0 },   // em reais
  descontoTipo:  { type: String, default: "", enum: ["", "percentual", "valor", "total"] },
  descontoInfo:  { type: String, default: "" },          // "10%", "arredondado para R$ 50,00"
  // ── Cortesia (pedido dos donos, 09/12/2026) ──
  // Item que a casa deu, marcado pelo dono no fechamento. Ele continua em
  // `itens` com a quantidade toda, porque saiu do estoque e vai na nota fiscal.
  // `it.cortesia` diz quantas unidades não foram cobradas; aqui fica o valor
  // delas. A conta é: subtotal - cortesia - desconto = total.
  cortesia:      { type: Number, default: 0, min: 0 },
  // ── Gorjeta ──
  // NAO e receita de venda: nao entra no faturamento nem na nota fiscal.
  // E dinheiro que entrou e pertence a equipe. Fica separado justamente para
  // o caixa fechar: total + gorjeta = o que o cliente pagou de fato.
  gorjeta:      { type: Number, default: 0, min: 0 },
  gorjetaTipo:  { type: String, default: "", enum: ["", "percentual", "valor", "recebido"] },
  gorjetaInfo:  { type: String, default: "" },   // "10%", "recebeu R$ 60,00"
  // Resumo (compatibilidade com o historico antigo): a forma unica, ou "misto".
  // "cortesia" = a comanda toda foi cortesia: total zero e nenhum pagamento.
  pagamento: { type: String, required: true, enum: ["pix", "cartao", "dinheiro", "misto", "cortesia"] },
  // Detalhe: a comanda pode ser dividida (metade dinheiro, metade pix)
  pagamentos: {
    type: [{
      tipo:  { type: String, enum: ["pix", "cartao", "dinheiro"], required: true },
      // So no cartao: credito ou debito. Nos totais do caixa os dois somam
      // juntos como "cartao"; a separacao e para a nota fiscal.
      cartao: { type: String, enum: ["", "credito", "debito"], default: "" },
      valor: { type: Number, required: true, min: 0 },
      _id: false,
    }],
    default: [],
  },
  // Troco: quanto o cliente entregou em dinheiro e quanto voltou. Sai no
  // recibo e ajuda a conferir a gaveta. Zero quando nao foi informado.
  recebidoDinheiro: { type: Number, default: 0, min: 0 },
  troco:            { type: Number, default: 0, min: 0 },
  // Troco em dinheiro de quem pagou no cartão/Pix (pedido da dona, 11/12/2026):
  // a conta é R$ 50, o cliente passa R$ 55 na maquininha e leva R$ 5 da gaveta.
  // Os pagamentos somam total + gorjeta + isto (o cartão bate com a
  // maquininha); o faturamento continua sendo o total e a conferência da
  // gaveta desconta o dinheiro que saiu.
  dinheiroDevolvido: { type: Number, default: 0, min: 0 },
  abertura: Date,
  fechamento: { type: Date, default: Date.now },
  // ── Trilha de edicao ──
  // Venda fechada e dinheiro ja contado. Se alguem corrige, tem que ficar
  // registrado o que era antes, quem mexeu e por que — senao o fechamento do
  // dia muda sozinho e ninguem sabe explicar.
  edicoes: {
    type: [{
      quando:  { type: Date, default: Date.now },
      por:     String,
      motivo:  String,
      antes:   Object,   // so os campos que mudaram
      _id: false,
    }],
    default: [],
  },
  // ── NFC-e ──
  // Cache denormalizado para a listagem nao precisar de lookup por venda.
  // A fonte da verdade e a colecao NotaFiscal.
  notaFiscalId:     { type: mongoose.Schema.Types.ObjectId, ref: "NotaFiscal", default: null },
  notaFiscalStatus: { type: String, default: "sem_nota", enum: ["sem_nota", "processando", "autorizada", "rejeitada", "cancelada", "erro"] },
}, { timestamps: true });

// ── NOTA FISCAL (NFC-e modelo 65) ────────────────────────────
const NotaFiscalSchema = new mongoose.Schema({
  // Origem: venda de salao ou pedido de delivery
  vendaId:   { type: mongoose.Schema.Types.ObjectId, ref: "VendaSalao", default: null },
  pedidoId:  { type: String, default: null },

  ambiente:  { type: String, required: true, enum: ["homologacao", "producao"] },
  status:    { type: String, required: true, default: "processando",
               enum: ["processando", "autorizada", "rejeitada", "cancelada", "erro"] },

  // Identificacao (preenchida apos autorizacao)
  numero:    { type: Number, default: null },
  serie:     { type: Number, default: null },
  chave:     { type: String, default: null },   // 44 digitos
  protocolo: { type: String, default: null },

  valorTotal:   { type: Number, required: true, min: 0 },
  cpfCliente:   { type: String, default: "" },  // opcional: "CPF na nota"
  nomeCliente:  { type: String, default: "" },
  itens:        { type: Array, default: [] },   // snapshot fiscal do que foi enviado
  // Taxa de entrega: nao e mercadoria, vai na nota como "outras despesas"
  outrasDespesas: { type: Number, default: 0, min: 0 },

  // Retorno do provedor
  refExterna:   { type: String, default: null },  // id usado na API fiscal (idempotencia)
  xmlUrl:       { type: String, default: null },
  danfeUrl:     { type: String, default: null },
  qrCode:       { type: String, default: null },
  urlConsulta:  { type: String, default: null },
  statusSefaz:  { type: String, default: "" },   // 100 = autorizado; outros = motivo da rejeicao
  mensagemErro: { type: String, default: "" },

  dataEmissao:     { type: Date, default: Date.now },
  dataAutorizacao: { type: Date, default: null },
  dataCancelamento:{ type: Date, default: null },
  motivoCancelamento: { type: String, default: "" },

  emitidoPor: { type: String, default: "" },  // role/nome de quem clicou

  // Emissão direta na SEFA-PR: o XML fica aqui (não há provedor guardando)
  cNF:                   { type: String, default: null },
  xml:                   { type: String, default: null },  // nfeProc (nota + protocolo) depois de autorizada; NFe assinada enquanto processa
  xmlCancelamento:       { type: String, default: null },  // procEventoNFe
  protocoloCancelamento: { type: String, default: null },
  prazoCancelamentoMin:  { type: Number, default: null },  // PR: 24h na emissão direta; provedores: 30 min
}, { timestamps: true });

const GarcomSchema = new mongoose.Schema({
  nome: { type: String, required: true },
  pin:  { type: String, required: true, unique: true },
  ativo: { type: Boolean, default: true },
  criadoEm: { type: Date, default: Date.now },
});

// ── FECHAMENTO DO DIA ──────────────────────────────────────────
const FechamentoDiaSchema = new mongoose.Schema({
  data:            { type: Date, default: Date.now },
  dataStr:         String,           // rotulo do expediente, so para exibir
  // A janela que ESTE fechamento cobriu. O caixa nao vira sozinho no relogio:
  // um periodo comeca onde o anterior terminou e so fecha no botao — e o que
  // da tempo de conferir e corrigir antes.
  periodoInicio:   Date,
  periodoFim:      Date,
  totalDelivery:   { type: Number, default: 0 },
  totalSalao:      { type: Number, default: 0 },
  totalGeral:      { type: Number, default: 0 },
  pedidosDelivery: { type: Number, default: 0 },
  vendasSalao:     { type: Number, default: 0 },
  porPagamento: {  // salão + delivery, por forma de pagamento
    pix:      { type: Number, default: 0 },
    cartao:   { type: Number, default: 0 },
    dinheiro: { type: Number, default: 0 },
  },
  // Delivery entregue sem forma marcada no cartao: fica aqui para a soma
  // continuar batendo com o total, em vez de sumir da conta.
  deliverySemForma: { type: Number, default: 0 },
  // Gorjeta nao e faturamento, mas ENTRA no dinheiro recebido. Guardar
  // separado e o que explica porPagamento ser maior que totalSalao.
  totalGorjetas:   { type: Number, default: 0 },
  // Valor dos itens que a casa deu de cortesia. Nao entra no total nem no
  // caixa: e so para os donos verem quanto foi dado no periodo.
  totalCortesias:  { type: Number, default: 0 },
  porGarcom: Array,   // [{ nome, vendas, total, gorjeta }]
  // Conferência da gaveta: quanto deveria ter x quanto foi contado
  caixa: {
    abertura:         { type: Number, default: null },   // fundo de troco informado em "Abrir caixa"
    dinheiroSalao:    { type: Number, default: 0 },
    dinheiroDelivery: { type: Number, default: 0 },
    deliveryNaGaveta: { type: Boolean, default: true },  // o dinheiro do delivery entrou na gaveta?
    reforcos:         { type: Number, default: 0 },
    retiradas:        { type: Number, default: 0 },
    gastosDoCaixa:    { type: Number, default: 0 },
    equipeDinheiro:   { type: Number, default: 0 },      // consumo da equipe pago em dinheiro na gaveta
    dinheiroDevolvido: { type: Number, default: 0 },     // troco em dinheiro de quem passou a mais no cartão/Pix
    esperado:         { type: Number, default: null },
    contado:          { type: Number, default: null },
    diferenca:        { type: Number, default: null },   // contado - esperado (+ sobrou, - faltou)
    movimentos:       { type: Array, default: [] },      // [{ tipo, valor, motivo, data }]
  },
  obs: String,
  criadoPor: String,
});

// ── ESTOQUE ────────────────────────────────────────────────────
const EstoqueSchema = new mongoose.Schema({
  nome:          { type: String, required: true },
  // Vazio = usa a categoria do item do cardápio vinculado (o painel resolve)
  categoria:     { type: String, default: "", trim: true, maxlength: 40 },
  unidade:       { type: String, default: "un" },
  quantidade:    { type: Number, default: 0, min: 0 },
  minimo:        { type: Number, default: 0, min: 0 },
  alertaEnviado: { type: Boolean, default: false },
  cardapioNomes: { type: [String], default: [] },
  consumoPorVenda: { type: Number, default: 1 },
  tipo:          { type: String, default: "normal" },
  capacidadeBarril: { type: Number, default: 0 },
  alertaTelefone: { type: String, default: "" },
  ativo:         { type: Boolean, default: true },
  criadoEm:      { type: Date, default: Date.now },
  // ── Formador de preço ──
  custoPorUnidade:  { type: Number, default: 0 },   // custo de compra por unidade
  margemDesejada:   { type: Number, default: 0 },   // margem em % desejada
  precoVendaAtual:  { type: Number, default: 0 },   // preço atual no cardápio (preenchido automaticamente)
});

const MovEstoqueSchema = new mongoose.Schema({
  estoqueId:   { type: mongoose.Schema.Types.ObjectId, ref: "Estoque" },
  estoqueNome: String,
  tipo:        { type: String, enum: ["entrada", "saida", "ajuste", "perda"] },
  quantidade:  Number,
  motivo:      String,   // "venda", "entrada mercadoria", "ajuste manual", "Caiu no chão"...
  vendaId:     String,   // referência à venda quando for saída automática
  horario:     { type: Date, default: Date.now },
  // Perda: o que saiu de fato do saldo (o estoque não fica negativo) e o
  // custo unitário no dia, para o relatório dizer quanto se perdeu em R$
  baixado:       Number,
  custoUnitario: Number,
  descricao:     String,   // perda: o que aconteceu, nas palavras de quem lançou
  // Produção: as saídas dos ingredientes e a entrada do produto apontam para
  // ela; só se desfazem juntas (DELETE /estoque/producao/:id)
  producaoId:    { type: mongoose.Schema.Types.ObjectId, default: undefined },
});

// Produção: ingredientes do estoque viram um produto pronto (3 kg de frango
// -> 40 espetos). Contas em estoque/producao.js.
const ProducaoSchema = new mongoose.Schema({
  produto: {
    estoqueId:     { type: mongoose.Schema.Types.ObjectId, ref: "Estoque" },
    nome:          String,
    unidade:       String,
    quantidade:    Number,
    custoUnitario: { type: Number, default: null },   // null = algum ingrediente sem custo
    custoAnterior: { type: Number, default: 0 },      // para desfazer
  },
  insumos: [{
    _id: false,
    estoqueId:     { type: mongoose.Schema.Types.ObjectId, ref: "Estoque" },
    nome:          String,
    unidade:       String,
    quantidade:    Number,   // o que foi usado (vale para o rendimento)
    baixado:       Number,   // o que saiu do saldo (o estoque não fica negativo)
    antes:         Number,
    custoUnitario: Number,
  }],
  custoTotal: { type: Number, default: 0 },
  semCusto:   { type: [String], default: [] },   // ingredientes sem custo cadastrado
  observacao: { type: String, default: "" },
  data:       { type: Date, default: Date.now },
  criadoPor:  { type: String, default: "" },
}, { timestamps: true });

const PedidoDB    = mongoose.model("Pedido",    PedidoSchema);
const CupomDB     = mongoose.model("Cupom",     CupomSchema);
const AvaliacaoDB = mongoose.model("Avaliacao", AvaliacaoSchema);
const FidelidadeDB = mongoose.model("Fidelidade", FidelidadeSchema);
const ConfigDB    = mongoose.model("Config",    ConfigSchema);
const CardapioDB  = mongoose.model("Cardapio",  CardapioSchema);
const VendaSalaoDB = mongoose.model("VendaSalao", VendaSalaoSchema);
const GarcomDB     = mongoose.model("Garcom",    GarcomSchema);
const EstoqueDB    = mongoose.model("Estoque",        EstoqueSchema);
const MovEstoqueDB = mongoose.model("MovEstoque",     MovEstoqueSchema);
// Baixa na hora da cozinha: uma linha por rodada (id gerado no painel). A
// chave única garante uma baixa só, mesmo com dois aparelhos gravando a mesa.
const BaixaRodadaSchema = new mongoose.Schema({
  chave:     { type: String, required: true, unique: true },   // id da rodada
  mesa:      Number,
  pedido:    { type: mongoose.Schema.Types.Mixed, default: {} },   // estoqueId -> o que a rodada pede
  baixado:   { type: mongoose.Schema.Types.Mixed, default: {} },   // estoqueId -> o que saiu de fato
  editadoEm: { type: String, default: null },
}, { timestamps: true, minimize: false });
const BaixaRodadaDB = mongoose.model("BaixaRodada", BaixaRodadaSchema);
const ProducaoDB   = mongoose.model("Producao",       ProducaoSchema);
const FechamentoDB = mongoose.model("FechamentoDia",  FechamentoDiaSchema);
const DespesaDB    = mongoose.model("Despesa",        DespesaSchema);
const CaixaMovimentoDB = mongoose.model("CaixaMovimento", CaixaMovimentoSchema);
const ConsumoInternoDB = mongoose.model("ConsumoInterno", ConsumoInternoSchema);
const NotaFiscalDB = mongoose.model("NotaFiscal",     NotaFiscalSchema);

// ── MESAS DO SALÃO ────────────────────────────────────────────
// Ate agora a comanda aberta vivia SO no localStorage do aparelho: o garcom
// lancava no celular dele e o caixa nunca via. So a venda FECHADA chegava ao
// servidor. Agora o estado da mesa e do servidor, e cada aparelho sincroniza.
const MesaSalaoSchema = new mongoose.Schema({
  mesaId:  { type: Number, required: true },
  dataStr: { type: String, required: true },   // dia operacional, nao data civil
  dados:   { type: Object, required: true },   // a mesa inteira, como o painel monta
  // Contador otimista: quem gravar com versao velha leva 409 e recarrega,
  // em vez de apagar o que outro aparelho acabou de lancar.
  versao:  { type: Number, default: 1 },
  porQuem: { type: String, default: "" },
  // Registro de um dia anterior cuja mesa ja foi tratada na virada (trazida
  // para este dia, ou regravada nele). Sem valor = ainda nao olhado.
  levadaPara: String,
}, { timestamps: true });
MesaSalaoSchema.index({ dataStr: 1, mesaId: 1 }, { unique: true });
const MesaSalaoDB = mongoose.model("MesaSalao", MesaSalaoSchema);

// Mesa liberada pelo adm SEM venda (conta ja paga, pedido cancelado). O que
// estava nela fica guardado aqui, com o motivo e quem liberou.
const LiberacaoMesaSchema = new mongoose.Schema({
  mesaId:  Number,
  dataStr: String,
  antes:   Object,
  motivo:  String,
  porQuem: String,
}, { timestamps: true });
const LiberacaoMesaDB = mongoose.model("LiberacaoMesa", LiberacaoMesaSchema);

// O periodo do caixa vai do fim do ultimo fechamento ate agora. Nunca vira
// sozinho: enquanto ninguem apertar "fechar caixa", tudo continua no mesmo
// periodo — e a dona pode conferir e corrigir antes de fechar.
// Sem nenhum fechamento gravado ainda, cai na janela do expediente abaixo.
async function periodoAbertoDoCaixa() {
  if (!mongoPronto()) return { inicio: janelaDiaOperacional().inicio, ultimo: null };
  try {
    const ultimo = await FechamentoDB.findOne().sort({ data: -1 }).lean();
    if (ultimo) {
      const inicio = ultimo.periodoFim ? new Date(ultimo.periodoFim) : new Date(ultimo.data);
      return { inicio, ultimo };
    }
  } catch (e) { console.error("Erro ao ler ultimo fechamento:", e.message); }
  return { inicio: janelaDiaOperacional().inicio, ultimo: null };
}

// Janela do expediente: das 06:00 de um dia as 06:00 do seguinte.
// A casa fecha 00:00, entao a comanda fechada 00:30 pertence ao expediente que
// comecou na vespera. Contando pela data civil ela caia no dia seguinte — e o
// fechamento do caixa da manha aparecia com "valores de ontem".
function janelaDiaOperacional(d = new Date()) {
  const inicio = new Date(d);
  if (inicio.getHours() < 6) inicio.setDate(inicio.getDate() - 1);
  inicio.setHours(6, 0, 0, 0);
  const fim = new Date(inicio);
  fim.setDate(fim.getDate() + 1);
  return { inicio, fim, dataStr: diaOperacional(d) };
}

// O dia vira as 06:00, nao a meia-noite: a casa fecha 00:00 e uma mesa aberta
// 23:40 nao pode sumir na virada.
function diaOperacional(d = new Date()) {
  const x = new Date(d);
  if (x.getHours() < 6) x.setDate(x.getDate() - 1);
  return x.getFullYear() + "-" + String(x.getMonth() + 1).padStart(2, "0") + "-" + String(x.getDate()).padStart(2, "0");
}

// ── FILA DE IMPRESSÃO ─────────────────────────────────────────
// A termica e Bluetooth e fica pareada num aparelho so (o do caixa).
// O celular do garcom nao alcanca ela, entao enfileira aqui.
const ImpressaoSchema = new mongoose.Schema({
  tipo:         { type: String, required: true, enum: ["cozinha", "recibo", "delivery"] },
  dados:        { type: Object, required: true },
  status:       { type: String, default: "pendente", enum: ["pendente", "processando", "impresso", "erro"] },
  origem:       { type: String, default: "" },   // quem mandou
  tentativas:   { type: Number, default: 0 },
  erro:         String,
  reservadoPor: String,
  reservadoEm:  Date,
  impressoEm:   Date,
}, { timestamps: true });
const ImpressaoDB = mongoose.model("Impressao", ImpressaoSchema);

async function conectarMongo() {
  try {
    await mongoose.connect(ENV.MONGO_URI);
    console.log("✅ MongoDB conectado!");
    await criarIndices();
    await inicializarDados();
  } catch (e) {
    console.error("⚠️  MongoDB falhou — usando memória:", e.message);
  }
}

async function criarIndices() {
  try {
    await PedidoDB.collection.createIndex({ horario: -1 });
    await PedidoDB.collection.createIndex({ status: 1 });
    await PedidoDB.collection.createIndex({ telefone: 1 });
    await PedidoDB.collection.createIndex({ id: 1 }, { unique: true });
    await VendaSalaoDB.collection.createIndex({ fechamento: -1 });
    await VendaSalaoDB.collection.createIndex({ garcom: 1 });
    await MovEstoqueDB.collection.createIndex({ estoqueId: 1, horario: -1 });
    await MovEstoqueDB.collection.createIndex({ tipo: 1, horario: -1 });
    await AvaliacaoDB.collection.createIndex({ horario: -1 });
    // dataStr deixou de ser unico: da para fechar o caixa mais de uma vez no
    // mesmo dia (dois turnos, ou uma conferencia no meio da noite). O indice
    // antigo precisa cair antes, senao o createIndex conflita.
    try {
      const indices = await FechamentoDB.collection.indexes();
      if (indices.some(i => i.name === "dataStr_1" && i.unique)) {
        await FechamentoDB.collection.dropIndex("dataStr_1");
        console.log("🔁 Indice unico de dataStr removido — fechamento multiplo liberado");
      }
    } catch { /* indice pode nem existir ainda */ }
    await FechamentoDB.collection.createIndex({ dataStr: 1 });
    await FechamentoDB.collection.createIndex({ data: -1 });
    await EstoqueDB.collection.createIndex({ ativo: 1, nome: 1 });
    await NotaFiscalDB.collection.createIndex({ dataEmissao: -1 });
    await NotaFiscalDB.collection.createIndex({ status: 1, dataEmissao: -1 });
    await NotaFiscalDB.collection.createIndex({ vendaId: 1 });
    await VendaSalaoDB.collection.createIndex({ notaFiscalStatus: 1, fechamento: -1 });
    await MesaSalaoDB.collection.createIndex({ dataStr: 1, mesaId: 1 }, { unique: true });
    // Salao de uma semana atras nao serve para nada: some sozinho
    await MesaSalaoDB.collection.createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 86400 });
    await ImpressaoDB.collection.createIndex({ status: 1, createdAt: 1 });
    // Ticket de ontem nao serve para nada: some sozinho depois de 24h
    await ImpressaoDB.collection.createIndex({ createdAt: 1 }, { expireAfterSeconds: 86400 });
    console.log("📊 Índices criados/verificados!");
  } catch (e) { console.error("Erro ao criar índices:", e.message); }
}

async function inicializarDados() {
  // Inicializa cardápio se vazio
  const totalCardapio = await CardapioDB.countDocuments();
  if (totalCardapio === 0) {
    await CardapioDB.insertMany(CARDAPIO);
    console.log("📦 Cardápio inicializado no banco!");
  } else {
    CARDAPIO = await CardapioDB.find().lean();
  }
  // O id do cardapio e um contador proprio, separado do _id do Mongo. Fixo no
  // codigo, ele voltava a 48 a cada restart e colidia com itens ja criados —
  // dois itens com o mesmo id fazem editar/excluir pegar o errado.
  nextItemId = CARDAPIO.reduce((max, i) => Math.max(max, Number(i.id) || 0), 0) + 1;
  await ligarEstoquePorNome();

  // Inicializa cupons se vazio
  const totalCupons = await CupomDB.countDocuments();
  if (totalCupons === 0) {
    await CupomDB.insertMany(cupons);
    console.log("🎟️  Cupons inicializados no banco!");
  } else {
    cupons = await CupomDB.find().lean();
  }

  // Carrega config salva
  const cfgSalva = await ConfigDB.findOne({ chave: "config" });
  if (cfgSalva) CONFIG = { ...CONFIG, ...cfgSalva.valor };

  // Carrega counter de pedidos
  const ultimoPedido = await PedidoDB.findOne().sort({ horario: -1 }).lean();
  if (ultimoPedido?.id) counter = parseInt(ultimoPedido.id) + 1;

  console.log("✅ Dados carregados do banco!");
}

// ── ESTADO DO WHATSAPP ────────────────────────────────────────
let sock = null;
let qrCodeBase64 = null;
let whatsappStatus = "disconnected"; // disconnected | qr | connected
// Pasta da sessao do WhatsApp. Configuravel para o teste automatico nao
// encostar na sessao de verdade.
let authDir = process.env.WHATSAPP_AUTH_DIR || "./auth_info";
// Cache simples (get/set/del/flushAll) no formato que o Baileys espera para
// o contador de reenvios. Guarda por 1h e limpa sozinho.
function criarCacheRetry() {
  const m = new Map();
  const TTL = 60 * 60 * 1000;
  return {
    get: (k) => { const e = m.get(k); if (!e) return undefined; if (Date.now() > e.ate) { m.delete(k); return undefined; } return e.v; },
    set: (k, v) => { m.set(k, { v, ate: Date.now() + TTL }); return true; },
    del: (k) => m.delete(k),
    flushAll: () => m.clear(),
  };
}
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 10;
let motivoWhatsapp = "";        // por que caiu, em portugues, para o painel

// Sem ninguem para ler o QR, o servidor ficava gerando um QR novo a cada 20s,
// dia e noite: em 11/2026 eram 3.400 linhas de log seguidas e uma conexao
// aberta com o WhatsApp o tempo todo, com o numero desligado havia semanas.
// Agora o QR fica disponivel por uma janela; passou dela, o pareamento entra
// em pausa e so volta quando alguem pede pelo painel (WhatsApp → QR Code).
const JANELA_QR_MS = Number(process.env.WHATSAPP_JANELA_QR_MS) || 10 * 60 * 1000;
let qrDesde = null;             // quando comecou a janela de QR atual
let pareamentoPausado = false;
const MOTIVO_PAUSA = "Ninguém leu o QR Code, então o pareamento entrou em pausa. Toque no botão abaixo para gerar um QR novo.";

function retomarPareamento() { pareamentoPausado = false; qrDesde = null; }
function pausarPareamento() {
  pareamentoPausado = true;
  qrDesde = null;
  qrCodeBase64 = null;
  whatsappStatus = "disconnected";
  motivoWhatsapp = MOTIVO_PAUSA;
  try { if (sock) { sock.ev.removeAllListeners(); sock.end(undefined); } } catch {}
  sock = null;
  console.log("📱 Pareamento do WhatsApp em pausa: ninguem leu o QR Code. Volta pelo painel (WhatsApp → Mostrar QR Code).");
}
const janelaDoQrVenceu = () => qrDesde !== null && Date.now() - qrDesde > JANELA_QR_MS;

// Sessao morta (numero desligado no celular, sessao expirada) faz o Baileys
// tentar restaurar e NUNCA emitir QR: o painel fica pedindo o QR para sempre.
// A saida e tirar a sessao da frente. Nunca apagamos: renomeia, para dar
// para voltar atras se for engano.
function arquivarSessaoWhatsapp() {
  try {
    if (!fs.existsSync(authDir)) return false;
    const destino = `${authDir}.old-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.renameSync(authDir, destino);
    console.log(`📱 Sessao do WhatsApp arquivada em ${destino}`);
    return true;
  } catch (e) {
    console.error("Nao consegui arquivar a sessao do WhatsApp:", e.message);
    return false;
  }
}
const temSessaoWhatsapp = () => { try { return fs.existsSync(authDir); } catch { return false; } };

// ── CONFIG ────────────────────────────────────────────────────
let CONFIG = {
  nomeEstabelecimento: "Império dos Espetos e Grill",
  nomeAgente: "Imperador",
  taxaEntrega: 5.00,
  tempoEntregaMin: 30,
  tempoEntregaMax: 45,
  horarioFuncionamento: {
    0: { aberto: false, abertura: "18:00", fechamento: "23:00" },
    1: { aberto: false, abertura: "18:00", fechamento: "23:00" },
    2: { aberto: true,  abertura: "18:00", fechamento: "23:00" },
    3: { aberto: true,  abertura: "18:00", fechamento: "23:00" },
    4: { aberto: true,  abertura: "18:00", fechamento: "23:00" },
    5: { aberto: true,  abertura: "17:00", fechamento: "00:00" },
    6: { aberto: true,  abertura: "17:00", fechamento: "00:00" },
  },
  mensagensAutomaticas: {
    ativo: true,
    preparando: "👨‍🍳 Seu pedido *#{id}* está sendo preparado! Em breve sai quentinho 🔥",
    entrega:    "🛵 Seu pedido *#{id}* saiu para entrega! Chegará em instantes 😄",
    entregue:   "✅ Pedido *#{id}* entregue! Obrigado, {cliente}! Bom apetite! 🍢",
    cancelado:  "❌ Seu pedido *#{id}* foi cancelado. Entre em contato conosco.",
  },
  fidelidade: { ativo: true, pedidosParaGanhar: 5, brinde: "1 espetinho grátis", mensagemGanhou: "🎉 Parabéns {cliente}! Você ganhou *{brinde}*! Mencione no próximo pedido 😄" },
  avaliacao:  { ativo: true, delayMinutos: 10, mensagem: "Olá {cliente}! Como foi seu pedido? Responda com uma nota de *1 a 5* ⭐", mensagemObrigado: "Obrigado pela avaliação, {cliente}! 💛" },
};

// ── CARDÁPIO ──────────────────────────────────────────────────
let CARDAPIO = [
  { id: 1,  categoria: "Tradicionais",    nome: "Alcatra",                 preco: 9.00,  tempoPreparo: 15, ativo: true, obs: null },
  { id: 2,  categoria: "Tradicionais",    nome: "Alcatra com legumes",     preco: 9.00,  tempoPreparo: 15, ativo: true, obs: null },
  { id: 3,  categoria: "Tradicionais",    nome: "Frango",                  preco: 9.00,  tempoPreparo: 12, ativo: true, obs: null },
  { id: 4,  categoria: "Tradicionais",    nome: "Frango com legumes",      preco: 9.00,  tempoPreparo: 12, ativo: true, obs: null },
  { id: 5,  categoria: "Tradicionais",    nome: "Tulipa na mostarda",      preco: 9.00,  tempoPreparo: 12, ativo: true, obs: null },
  { id: 6,  categoria: "Tradicionais",    nome: "Linguiça",                preco: 9.00,  tempoPreparo: 10, ativo: true, obs: null },
  { id: 7,  categoria: "Tradicionais",    nome: "Coraçãozinho de frango",  preco: 9.00,  tempoPreparo: 10, ativo: true, obs: null },
  { id: 8,  categoria: "Tradicionais",    nome: "Panceta suína",           preco: 9.00,  tempoPreparo: 15, ativo: true, obs: null },
  { id: 9,  categoria: "Tradicionais",    nome: "Pão de alho",             preco: 8.00,  tempoPreparo: 5,  ativo: true, obs: null },
  { id: 10, categoria: "Especiais",       nome: "Picanha meia lua",        preco: 15.00, tempoPreparo: 20, ativo: true, obs: "no sal grosso" },
  { id: 11, categoria: "Especiais",       nome: "Cordeiro",                preco: 13.00, tempoPreparo: 25, ativo: true, obs: null },
  { id: 12, categoria: "Especiais",       nome: "Kafta com queijo",        preco: 11.00, tempoPreparo: 15, ativo: true, obs: null },
  { id: 13, categoria: "Especiais",       nome: "Medalhão frango",         preco: 11.00, tempoPreparo: 15, ativo: true, obs: null },
  { id: 14, categoria: "Especiais",       nome: "Medalhão mignon",         preco: 11.00, tempoPreparo: 18, ativo: true, obs: null },
  { id: 15, categoria: "Especiais",       nome: "Medalhão suíno",          preco: 11.00, tempoPreparo: 18, ativo: true, obs: null },
  { id: 16, categoria: "Especiais",       nome: "Queijo coalho",           preco: 10.00, tempoPreparo: 8,  ativo: true, obs: null },
  { id: 17, categoria: "Doces",           nome: "Romeu e Julieta",         preco: 11.00, tempoPreparo: 8,  ativo: true, obs: null },
  { id: 18, categoria: "Doces",           nome: "Morango com chocolate",   preco: 10.00, tempoPreparo: 8,  ativo: true, obs: null },
  { id: 19, categoria: "Doces",           nome: "Uva com chocolate",       preco: 10.00, tempoPreparo: 8,  ativo: true, obs: null },
  { id: 20, categoria: "Churrasco Grego", nome: "Churrasco Grego",         preco: 18.00, tempoPreparo: 25, ativo: true, obs: null },
  { id: 21, categoria: "Acompanhamentos", nome: "Vinagrete",               preco: 2.00,  tempoPreparo: 2,  ativo: true, obs: null },
  { id: 22, categoria: "Acompanhamentos", nome: "Farofa",                  preco: 1.00,  tempoPreparo: 2,  ativo: true, obs: null },
  { id: 23, categoria: "Acompanhamentos", nome: "Molho alho",              preco: 2.00,  tempoPreparo: 2,  ativo: true, obs: null },
  { id: 24, categoria: "Água",            nome: "Água com gás",            preco: 4.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 25, categoria: "Água",            nome: "Água sem gás",            preco: 4.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 26, categoria: "Suco",            nome: "Suco 200ml",              preco: 6.00,  tempoPreparo: 5,  ativo: true, obs: "Super Suco" },
  { id: 27, categoria: "Suco",            nome: "Suco 900ml",              preco: 12.00, tempoPreparo: 5,  ativo: true, obs: "Super Suco" },
  { id: 28, categoria: "Suco",            nome: "Suco 1.700ml",            preco: 20.00, tempoPreparo: 5,  ativo: true, obs: "Super Suco" },
  { id: 29, categoria: "Refrigerantes",   nome: "Coca-Cola 2L",            preco: 14.00, tempoPreparo: 1,  ativo: true, obs: null },
  { id: 30, categoria: "Refrigerantes",   nome: "Coca-Cola Zero 2L",       preco: 14.00, tempoPreparo: 1,  ativo: true, obs: null },
  { id: 31, categoria: "Refrigerantes",   nome: "Guaraná 2L",              preco: 14.00, tempoPreparo: 1,  ativo: true, obs: null },
  { id: 32, categoria: "Refrigerantes",   nome: "Coca-Cola 1L",            preco: 10.00, tempoPreparo: 1,  ativo: true, obs: null },
  { id: 33, categoria: "Refrigerantes",   nome: "Coca-Cola Lata",          preco: 6.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 34, categoria: "Refrigerantes",   nome: "Coca-Cola Zero Lata",     preco: 6.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 35, categoria: "Refrigerantes",   nome: "Sprite Lata",             preco: 6.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 36, categoria: "Refrigerantes",   nome: "Guaraná Lata",            preco: 6.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 37, categoria: "Refrigerantes",   nome: "Fanta Laranja Lata",      preco: 6.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 38, categoria: "Refrigerantes",   nome: "Fanta Uva Lata",          preco: 6.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 39, categoria: "Cervejas",        nome: "Sol Long Neck",           preco: 8.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 40, categoria: "Cervejas",        nome: "Heineken Long Neck",      preco: 10.00, tempoPreparo: 1,  ativo: true, obs: null },
  { id: 41, categoria: "Cervejas",        nome: "Heineken Zero Long Neck", preco: 10.00, tempoPreparo: 1,  ativo: true, obs: null },
  { id: 42, categoria: "Cervejas",        nome: "Brahma Lata",             preco: 7.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 43, categoria: "Cervejas",        nome: "Skol Lata",               preco: 7.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 44, categoria: "Cervejas",        nome: "Amstel Lata",             preco: 7.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 45, categoria: "Cervejas",        nome: "Chopp",                   preco: 10.00, tempoPreparo: 3,  ativo: true, obs: "caneca" },
  { id: 46, categoria: "Cervejas",        nome: "Chopp Vinho",             preco: 12.00, tempoPreparo: 3,  ativo: true, obs: "caneca" },
  { id: 47, categoria: "Energético",      nome: "Monster",                 preco: 12.00, tempoPreparo: 1,  ativo: true, obs: null },
  // ── Itens pedidos pela casa em 05/09/2026 ──
  { id: 48, categoria: "Acompanhamentos", nome: "Porção de arroz",               preco: 8.00,  tempoPreparo: 5,  ativo: true, obs: null },
  { id: 49, categoria: "Acompanhamentos", nome: "Porção de feijão",              preco: 8.00,  tempoPreparo: 5,  ativo: true, obs: "com bacon e calabresa" },
  { id: 50, categoria: "Acompanhamentos", nome: "Mandioca",                      preco: 5.00,  tempoPreparo: 8,  ativo: true, obs: null },
  { id: 51, categoria: "Tradicionais",    nome: "Sambiquira",                    preco: 6.00,  tempoPreparo: 12, ativo: true, obs: null },
  { id: 52, categoria: "Especiais",       nome: "Alcatra com queijo",            preco: 12.00, tempoPreparo: 15, ativo: true, obs: null },
  { id: 53, categoria: "Especiais",       nome: "Mignon com calabresa",          preco: 15.00, tempoPreparo: 18, ativo: true, obs: null },
  { id: 54, categoria: "Doces",           nome: "Queijo com doce de leite",      preco: 12.00, tempoPreparo: 8,  ativo: true, obs: null },
  { id: 55, categoria: "Refrigerantes",   nome: "Coca-Cola 600ml",               preco: 8.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 56, categoria: "Refrigerantes",   nome: "Coca-Cola Zero 600ml",          preco: 8.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 57, categoria: "Refrigerantes",   nome: "Guaraná Antarctica 600ml",      preco: 8.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 58, categoria: "Refrigerantes",   nome: "Guaraná Antarctica Zero 600ml", preco: 8.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 59, categoria: "Suco",            nome: "Suco de Uva 200ml",             preco: 6.00,  tempoPreparo: 5,  ativo: true, obs: null },
  { id: 60, categoria: "Suco",            nome: "Suco de Laranja 200ml",         preco: 6.00,  tempoPreparo: 5,  ativo: true, obs: null },
  { id: 61, categoria: "Suco",            nome: "Suco de Uva 900ml",             preco: 12.00, tempoPreparo: 5,  ativo: true, obs: null },
  { id: 62, categoria: "Suco",            nome: "Suco de Laranja 900ml",         preco: 12.00, tempoPreparo: 5,  ativo: true, obs: null },
  { id: 63, categoria: "Cervejas",        nome: "Michelob Ultra",                preco: 10.00, tempoPreparo: 1,  ativo: true, obs: null },
  { id: 64, categoria: "Cervejas",        nome: "Ice Smirnoff",                  preco: 12.00, tempoPreparo: 1,  ativo: true, obs: null },
  { id: 65, categoria: "Guloseimas",      nome: "Pão de mel",                    preco: 11.00, tempoPreparo: 1,  ativo: true, obs: null },
  { id: 66, categoria: "Guloseimas",      nome: "Trufa",                         preco: 7.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 67, categoria: "Guloseimas",      nome: "Trident",                       preco: 3.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 68, categoria: "Guloseimas",      nome: "Halls",                         preco: 3.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 69, categoria: "Guloseimas",      nome: "Mentos",                        preco: 3.00,  tempoPreparo: 1,  ativo: true, obs: null },
  { id: 70, categoria: "Refeições",       nome: "Jantinha Imperial",             preco: 18.00, tempoPreparo: 15, ativo: true, obs: "arroz, feijão com bacon e calabresa, mandioca cozida, vinagrete, farofa, molho da casa" },
  { id: 71, categoria: "Refeições",       nome: "Lanche Imperial",               preco: 18.00, tempoPreparo: 15, ativo: true, obs: "pão com gergelim, kafta com queijo, molho da casa, barbecue, vinagrete, alface — outro sabor de espeto altera o valor" },
];
let nextItemId = 72;

// ── CUPONS ────────────────────────────────────────────────────
let cupons = [
  { codigo: "BEMVINDO10", tipo: "percentual", valor: 10, ativo: true, usoMax: 100, usoAtual: 0, validade: null, descricao: "10% de desconto boas-vindas" },
  { codigo: "FRETE0",     tipo: "frete",      valor: 0,  ativo: true, usoMax: 50,  usoAtual: 0, validade: null, descricao: "Frete grátis" },
];

// ── FIDELIDADE ────────────────────────────────────────────────
const fidelidadeClientes = new Map();
// Cache em memoria; a fonte da verdade e o FidelidadeDB (sobrevive a restart)
function getFidelidade(tel) {
  if (!fidelidadeClientes.has(tel)) fidelidadeClientes.set(tel, { pedidosEntregues: 0, brindesGanhos: 0 });
  return fidelidadeClientes.get(tel);
}
// Le do banco e popula o cache. Usar antes de qualquer leitura que precise ser correta.
async function carregarFidelidade(tel) {
  try {
    const doc = await FidelidadeDB.findOne({ telefone: tel }).lean();
    if (doc) {
      const dados = { pedidosEntregues: doc.pedidosEntregues || 0, brindesGanhos: doc.brindesGanhos || 0 };
      fidelidadeClientes.set(tel, dados);
      return dados;
    }
  } catch (e) { console.error("Erro ao carregar fidelidade:", e.message); }
  return getFidelidade(tel);
}

// ── AVALIAÇÕES ────────────────────────────────────────────────
const avaliacoes = [];
const aguardandoAvaliacao = new Map();
const timersAvaliacao = new Map();

// ── PEDIDOS ───────────────────────────────────────────────────
const pedidos = [];
let counter = 1;

// ── MEMÓRIA CONVERSAS ─────────────────────────────────────────
const conversas = new Map();
function getHist(tel) { if (!conversas.has(tel)) conversas.set(tel, []); return conversas.get(tel); }
function addMsg(tel, role, content) {
  const h = getHist(tel);
  h.push({ role, content });
  if (h.length > 40) h.splice(0, h.length - 40);
}

// ── HELPERS ───────────────────────────────────────────────────
// Um lugar so para "quanto custa agora". O modo evento (preco promocional)
// saiu em 11/2026 a pedido da casa; hoje e sempre o preco do cardapio.
function precoAtual(item) {
  return item.preco;
}

function estaAberto() {
  const agora = new Date();
  const h = CONFIG.horarioFuncionamento[agora.getDay()];
  if (!h?.aberto) return false;
  const [hAb, mAb] = h.abertura.split(":").map(Number);
  const [hFe, mFe] = h.fechamento.split(":").map(Number);
  const now = agora.getHours() * 60 + agora.getMinutes();
  const ab = hAb * 60 + mAb;
  let fe = hFe * 60 + mFe;
  // Fechamento apos meia-noite (ex.: 17:00 -> 01:00): a janela cruza o dia
  if (fe <= ab) fe += 1440;
  const nowAjustado = now < ab ? now + 1440 : now; // madrugada ainda pertence a janela do dia anterior
  return nowAjustado >= ab && nowAjustado < fe;
}

function proximaAbertura() {
  const dias = ["Domingo","Segunda","Terça","Quarta","Quinta","Sexta","Sábado"];
  for (let i = 1; i <= 7; i++) {
    const dia = (new Date().getDay() + i) % 7;
    const h = CONFIG.horarioFuncionamento[dia];
    if (h?.aberto) return `${dias[dia]} a partir das ${h.abertura}`;
  }
  return "em breve";
}

function calcularTempoPreparo(itens) {
  if (!itens?.length) return CONFIG.tempoEntregaMin;
  const max = Math.max(...itens.map(i => {
    const item = CARDAPIO.find(c => c.nome.toLowerCase() === i.nome?.toLowerCase());
    return item ? item.tempoPreparo : 10;
  }));
  return max + CONFIG.tempoEntregaMin;
}

function aplicarCupom(subtotal, codigo) {
  if (!codigo) return { desconto: 0 };
  const cupom = cupons.find(c => c.codigo.toUpperCase() === codigo.toUpperCase() && c.ativo);
  if (!cupom) return { desconto: 0, erro: "Cupom inválido." };
  if (cupom.usoMax && cupom.usoAtual >= cupom.usoMax) return { desconto: 0, erro: "Cupom esgotado." };
  let desconto = 0;
  if (cupom.tipo === "percentual") desconto = subtotal * (cupom.valor / 100);
  else if (cupom.tipo === "fixo") desconto = Math.min(cupom.valor, subtotal);
  else if (cupom.tipo === "frete") desconto = CONFIG.taxaEntrega;
  return { desconto: parseFloat(desconto.toFixed(2)), cupom };
}

function formatMsg(tpl, pedido) {
  return tpl
    .replace(/{id}/g, pedido.id)
    .replace(/{cliente}/g, pedido.cliente)
    .replace(/{brinde}/g, CONFIG.fidelidade.brinde)
    .replace(/{total}/g, pedido.total?.toFixed(2));
}

function cardapioTexto() {
  // Ordem alfabetica dentro de cada categoria (mesma regra do painel); as
  // categorias ficam na ordem em que aparecem no cadastro.
  const ordemCat = [...new Set(CARDAPIO.map(i => i.categoria))];
  const ativos = CARDAPIO.filter(i => i.ativo).sort((a, b) =>
    (ordemCat.indexOf(a.categoria) - ordemCat.indexOf(b.categoria)) ||
    String(a.nome || "").localeCompare(String(b.nome || ""), "pt-BR", { sensitivity: "base" }));
  return Object.entries(
    ativos.reduce((acc, item) => {
      if (!acc[item.categoria]) acc[item.categoria] = [];
      const precoTxt = `R$${precoAtual(item).toFixed(2)}`;
      // Lanche montado: o cliente escolhe o espeto e o preco soma
      const linhaPreco = ehMontado(item) ? textoMontado(item, CARDAPIO, precoAtual) : precoTxt;
      acc[item.categoria].push(`  • ${item.nome}${item.obs ? ` (${item.obs})` : ""}: ${linhaPreco}`);
      return acc;
    }, {})
  ).map(([cat, items]) => `${cat}:\n${items.join("\n")}`).join("\n\n");
}

// Instrucao da IA para o lanche que leva o espeto escolhido pelo cliente.
// Sem isso ela inventava um preco fixo e o pedido era recusado na validacao.
function regraMontados() {
  const montados = CARDAPIO.filter(i => i.ativo && ehMontado(i));
  if (!montados.length) return "";
  const linhas = montados.map(i => {
    const ops = opcoesMontado(i, CARDAPIO, precoAtual);
    const exemplo = ops.length ? ` Ex.: "${i.nome} (${ops[0].nome})" = R$${ops[0].preco.toFixed(2)}.` : "";
    return `  • ${i.nome}: R$${precoAtual(i).toFixed(2)} (base) + o espetinho escolhido.${exemplo}`;
  }).join("\n");
  return `
🥪 LANCHES MONTADOS — o preço é a base MAIS o espetinho escolhido:
${linhas}
  Pergunte qual espetinho o cliente quer ANTES de fechar o pedido.
  No JSON, escreva o nome assim: "Nome do lanche (Nome do espetinho)", com o preço já somado.
  Pode ir mais de um espeto no mesmo lanche: "Nome do lanche (Picanha meia lua + Frango)"
  ou "Nome do lanche (2x Frango)". Nesse caso a base entra UMA vez só:
  preço = base + a soma dos espetos escolhidos.
`;
}

function buildSystemPrompt(tel) {
  const aberto = estaAberto();
  const telLimpo = tel ? tel.replace("@s.whatsapp.net","").replace("@lid","").replace(/\D/g,"") : "";
  return `Você é o assistente virtual do *${CONFIG.nomeEstabelecimento}* 👑🔥
Seu nome é *${CONFIG.nomeAgente}*.

STATUS: ${aberto ? "✅ LOJA ABERTA" : `🔴 LOJA FECHADA — próxima abertura: ${proximaAbertura()}. NÃO aceite pedidos.`}

TELEFONE DO CLIENTE: ${telLimpo} (já capturado automaticamente — NUNCA peça o número de telefone ao cliente)

FIDELIDADE: A cada ${CONFIG.fidelidade.pedidosParaGanhar} pedidos o cliente ganha ${CONFIG.fidelidade.brinde}.

CUPONS: Só aplique desconto se o cliente mencionar um cupom espontaneamente. NUNCA ofereça, sugira ou mencione cupons por iniciativa própria.

Seu trabalho (apenas quando ABERTO):
1. Recepcionar o cliente de forma calorosa
2. Apresentar cardápio quando pedido
3. Anotar pedido, calcular total
4. Coletar apenas nome e endereço (telefone já capturado automaticamente)
5. Confirmar pedido com resumo

CARDÁPIO:
${cardapioTexto()}
${regraMontados()}
Taxa de entrega: R$ ${CONFIG.taxaEntrega.toFixed(2)}
Tempo estimado: ${CONFIG.tempoEntregaMin} a ${CONFIG.tempoEntregaMax} minutos

Ao finalizar inclua exatamente:
<PEDIDO_FINALIZADO>
{"cliente":"nome","telefone":"${telLimpo}","endereco":"endereço","itens":[{"nome":"item","qty":1,"preco":9.00}],"subtotal":0.00,"desconto":0.00,"cupom":"","total":0.00,"obs":"","tempoPreparo":0}
</PEDIDO_FINALIZADO>

Responda SEMPRE em português brasileiro.`;
}

// ── CLAUDE API ────────────────────────────────────────────────
// Um lugar so para trocar o modelo. Estava preso em claude-sonnet-4, duas
// geracoes atras — modelo antigo erra mais o JSON do pedido e inventa item
// que nao existe no cardapio.
const MODELO_IA = process.env.MODELO_IA || "claude-sonnet-5";
// Ultima falha da IA, para o dono ver no painel em vez de descobrir pelo
// cliente reclamando. A casa relatou o bot repetindo "tive uma instabilidade":
// isso e sempre erro nesta chamada, e o motivo estava indo so para o log.
let ultimaFalhaIA = null;   // { quando, status, mensagem }

function registrarFalhaIA(status, mensagem) {
  ultimaFalhaIA = { quando: new Date().toISOString(), status: status || null, mensagem };
  console.error(`[IA] ${status || "sem status"}: ${mensagem}`);
}

// 429 e 5xx sao passageiros — nao valem uma desculpa ao cliente na primeira vez.
const STATUS_RETENTAVEL = new Set([429, 500, 502, 503, 504, 529]);

async function chamarClaude(historico, tel, tentativa = 1) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 45000); // 45s: evita request pendurada
  let res;
  try {
    res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": ENV.ANTHROPIC_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODELO_IA, max_tokens: 4000, system: buildSystemPrompt(tel), messages: historico }),
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    // Timeout ou rede: vale uma segunda chance antes de desistir
    if (tentativa === 1) {
      registrarFalhaIA(null, `falha de rede (${e.name === "AbortError" ? "timeout 45s" : e.message}) — tentando de novo`);
      await new Promise(r => setTimeout(r, 1500));
      return chamarClaude(historico, tel, 2);
    }
    registrarFalhaIA(null, e.name === "AbortError" ? "timeout de 45s na Claude API" : e.message);
    throw e;
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    // O corpo da resposta diz o motivo exato (modelo inexistente, credito
    // acabado, chave revogada). Antes so o numero do status chegava ao log.
    let detalhe = "";
    try {
      const corpo = await res.json();
      detalhe = corpo?.error?.message || JSON.stringify(corpo).slice(0, 200);
    } catch { detalhe = await res.text().catch(() => "").then(t => String(t).slice(0, 200)); }

    if (STATUS_RETENTAVEL.has(res.status) && tentativa === 1) {
      registrarFalhaIA(res.status, `${detalhe} — tentando de novo`);
      await new Promise(r => setTimeout(r, 2000));
      return chamarClaude(historico, tel, 2);
    }

    const amigavel =
      res.status === 401 ? "chave da IA invalida ou revogada (ANTHROPIC_KEY)"
      : res.status === 404 ? `modelo "${MODELO_IA}" nao existe ou foi descontinuado`
      : res.status === 400 && /credit|balance/i.test(detalhe) ? "credito da conta Anthropic esgotado"
      : res.status === 429 ? "limite de requisicoes da Anthropic atingido"
      : `erro ${res.status} na Claude API`;

    registrarFalhaIA(res.status, `${amigavel}${detalhe ? " — " + detalhe : ""}`);
    throw new Error(amigavel);
  }

  ultimaFalhaIA = null;   // voltou a funcionar
  const data = await res.json();

  // Resposta cortada no meio nao pode ir para o cliente: com o cardapio
  // grande, 1000 tokens truncavam o JSON do pedido e o bot mandava frase
  // pela metade como se estivesse completa.
  if (data.stop_reason === "max_tokens") {
    console.error(`Resposta truncada por max_tokens (tel ${tel}).`);
    throw new Error("Resposta da IA truncada — max_tokens curto demais.");
  }

  // Junta todos os blocos de texto, nao so o primeiro
  const texto = (data.content || [])
    .filter(b => b.type === "text")
    .map(b => b.text)
    .join("")
    .trim();
  return texto || "Desculpe, tive um probleminha. Pode repetir?";
}

// Valida o JSON que a IA emitiu antes de virar pedido no banco.
// Sem isso, campo faltando ou valor absurdo gerava ValidationError e o
// pedido era perdido em silencio DEPOIS do cliente ja ter sido confirmado.
function validarPedidoIA(d) {
  const erros = [];
  if (!d || typeof d !== "object") return ["payload nao e objeto"];
  if (!Array.isArray(d.itens) || d.itens.length === 0) erros.push("sem itens");
  if (Array.isArray(d.itens) && d.itens.length > 50) erros.push("itens demais");
  if (!d.cliente || typeof d.cliente !== "string" || !d.cliente.trim()) erros.push("sem cliente");
  if (!d.endereco || typeof d.endereco !== "string" || !d.endereco.trim()) erros.push("sem endereco");
  for (const it of (Array.isArray(d.itens) ? d.itens : [])) {
    if (!it || typeof it.nome !== "string" || !it.nome.trim()) { erros.push("item sem nome"); break; }
    const q = Number(it.qty);
    if (it.qty !== undefined && (!Number.isFinite(q) || q <= 0)) { erros.push("qty invalida em " + it.nome); break; }
  }
  return erros;
}

function extrairPedido(texto) {
  const match = texto.match(/<PEDIDO_FINALIZADO>([\s\S]*?)<\/PEDIDO_FINALIZADO>/);
  if (!match) return null;
  try { return JSON.parse(match[1].trim()); } catch { return null; }
}

// ── ENVIAR MENSAGEM WHATSAPP ──────────────────────────────────
async function enviarMsg(tel, texto) {
  if (!sock || whatsappStatus !== "connected") {
    console.log("⚠️ WhatsApp não conectado, mensagem não enviada para", tel);
    return;
  }
  const limpo = texto.replace(/<PEDIDO_FINALIZADO>[\s\S]*?<\/PEDIDO_FINALIZADO>/g, "").trim();
  const jid = tel.includes("@") ? tel : `${tel}@s.whatsapp.net`;
  await sock.sendMessage(jid, { text: limpo });
}

async function enviarMsgStatus(pedido, status) {
  if (!CONFIG.mensagensAutomaticas.ativo) return;
  const tpl = CONFIG.mensagensAutomaticas[status];
  if (!tpl || !pedido.telefone) return;
  await enviarMsg(pedido.telefone, formatMsg(tpl, pedido));
}

function agendarAvaliacao(pedido) {
  if (!CONFIG.avaliacao.ativo) return;
  const timer = setTimeout(async () => {
    const msg = CONFIG.avaliacao.mensagem.replace(/{cliente}/g, pedido.cliente);
    await enviarMsg(pedido.telefone, msg);
    aguardandoAvaliacao.set(pedido.telefone, pedido.id);
  }, CONFIG.avaliacao.delayMinutos * 60 * 1000);
  timersAvaliacao.set(pedido.id, timer);
}

async function checarFidelidade(pedido) {
  if (!CONFIG.fidelidade.ativo) return;
  const meta = Math.max(1, Number(CONFIG.fidelidade.pedidosParaGanhar) || 1); // evita divisao por zero
  // Incremento atomico no banco — evita perder contagem em concorrencia e sobrevive a restart
  let f;
  try {
    const doc = await FidelidadeDB.findOneAndUpdate(
      { telefone: pedido.telefone },
      { $inc: { pedidosEntregues: 1 } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
    f = { pedidosEntregues: doc.pedidosEntregues || 1, brindesGanhos: doc.brindesGanhos || 0 };
  } catch (e) {
    console.error("Erro ao incrementar fidelidade no DB, usando memoria:", e.message);
    f = getFidelidade(pedido.telefone);
    f.pedidosEntregues += 1;
  }
  fidelidadeClientes.set(pedido.telefone, f);

  if (f.pedidosEntregues % meta === 0) {
    f.brindesGanhos += 1;
    try { await FidelidadeDB.updateOne({ telefone: pedido.telefone }, { $inc: { brindesGanhos: 1 } }); }
    catch (e) { console.error("Erro ao registrar brinde:", e.message); }
    const msg = CONFIG.fidelidade.mensagemGanhou
      .replace(/{cliente}/g, pedido.cliente)
      .replace(/{total}/g, f.pedidosEntregues)
      .replace(/{brinde}/g, CONFIG.fidelidade.brinde);
    await enviarMsg(pedido.telefone, msg);
  }
}

// ── BAILEYS — CONECTAR WHATSAPP ───────────────────────────────
let conectandoWhatsApp = false;


// ── FILA DE MENSAGENS POR CLIENTE ─────────────────────────────
// No WhatsApp ninguem escreve o pedido inteiro numa mensagem so: manda
// "quero 2 espetos", depois "de picanha", depois o endereco. Cada uma
// disparava uma chamada a IA em PARALELO, todas mexendo no MESMO historico.
// Resultado: o bot respondia duas vezes, se contradizia, ou respondia a
// primeira frase ignorando o resto.
//
// Duas camadas resolvem isso:
//   1) espera curta juntando o que o cliente digitar em seguida;
//   2) fila serial por telefone — a rodada seguinte so comeca quando a
//      anterior termina.
const ESPERA_MENSAGEM_MS = 2500;
const bufferMensagens = new Map();   // tel -> { textos, timer }
const filaPorCliente   = new Map();  // tel -> promessa da ultima rodada

function enfileirarPorCliente(tel, tarefa) {
  const anterior = filaPorCliente.get(tel) || Promise.resolve();
  // .then(tarefa, tarefa): a proxima roda mesmo se a anterior falhou
  const atual = anterior.then(tarefa, tarefa).catch(e => {
    console.error(`Erro na fila de ${tel}:`, e?.message || e);
  });
  filaPorCliente.set(tel, atual);
  atual.finally(() => { if (filaPorCliente.get(tel) === atual) filaPorCliente.delete(tel); });
  return atual;
}

function agendarMensagem(tel, texto) {
  const b = bufferMensagens.get(tel) || { textos: [], timer: null };
  b.textos.push(texto);
  if (b.timer) clearTimeout(b.timer);
  b.timer = setTimeout(() => {
    bufferMensagens.delete(tel);
    const junto = b.textos.join("\n");
    enfileirarPorCliente(tel, () => processarMensagemCliente(tel, junto));
  }, ESPERA_MENSAGEM_MS);
  bufferMensagens.set(tel, b);
}

// Processa UMA rodada de conversa de um cliente. Chamada sempre pela fila,
// nunca direto: duas chamadas simultaneas mexeriam no mesmo historico.
async function processarMensagemCliente(tel, texto) {
    // Verifica avaliação pendente
    if (aguardandoAvaliacao.has(tel)) {
      const nota = parseInt(texto.trim());
      if (nota >= 1 && nota <= 5) {
        const pedidoId = aguardandoAvaliacao.get(tel);
        const pedido = pedidos.find(p => p.id === pedidoId);
        const novaAv = { pedidoId, telefone: tel, cliente: pedido?.cliente || tel, nota, horario: new Date().toISOString() };
          avaliacoes.push(novaAv);
          try { await AvaliacaoDB.create(novaAv); } catch (e) { console.error("Erro ao salvar avaliação:", e.message); }
        aguardandoAvaliacao.delete(tel);
        const agradecimento = CONFIG.avaliacao.mensagemObrigado.replace(/{cliente}/g, pedido?.cliente || "");
        await enviarMsg(tel, agradecimento);
        return;
      }
      aguardandoAvaliacao.delete(tel);
    }

    try {
      addMsg(tel, "user", texto);
      const resposta = await chamarClaude(getHist(tel), tel);
      addMsg(tel, "assistant", resposta);

      const dadosPedido = extrairPedido(resposta);
      if (dadosPedido) {
        // ── Validação do JSON gerado pela IA ──
        // Antes: qualquer coisa que o modelo emitisse ia direto pro banco.
        const erros = validarPedidoIA(dadosPedido);
        if (erros.length) {
          console.error(`Pedido invalido de ${tel}:`, erros.join(" | "));
          await enviarMsg(tel, "😅 Tive um probleminha para registrar seu pedido. Pode confirmar os itens novamente, por favor?");
          return;
        }

        // Reforça preços do cardápio: vale o cadastrado, não o que a IA escreveu.
        // Item fora do cardápio é rejeitado: antes mantinha o preço inventado pela IA.
        const itensValidados = [];
        for (const it of dadosPedido.itens) {
          const cardapioItem = CARDAPIO.find(c => c.nome.toLowerCase() === String(it.nome).toLowerCase());
          // "Lanche Imperial (Picanha meia lua)": base + espeto, preco somado aqui
          const montado = cardapioItem ? null : lerItemMontado(it.nome, CARDAPIO, precoAtual);
          if (!cardapioItem && !montado) {
            console.error(`Item fora do cardapio recusado: "${it.nome}" (tel ${tel})`);
            await enviarMsg(tel, `😕 Não encontrei *${it.nome}* no cardápio. Pode conferir o pedido?`);
            itensValidados.length = 0;
            break;
          }
          const qty = Math.min(99, Math.max(1, Math.floor(Number(it.qty) || 1)));
          const obs = typeof it.obs === "string" ? it.obs.slice(0, 120) : undefined;
          itensValidados.push(montado
            ? { nome: montado.nome, nomeBase: montado.base.nome, espetos: montado.espetos, qty, preco: montado.preco, obs }
            : { nome: cardapioItem.nome, qty, preco: precoAtual(cardapioItem), obs });
        }
        if (!itensValidados.length) return;

        const subtotal = itensValidados.reduce((s, i) => s + i.qty * i.preco, 0);

        // Desconto só existe via cupom validado. Antes, o valor vinha direto da IA.
        let desconto = 0;
        let cupomAplicado = "";
        if (dadosPedido.cupom) {
          const r = aplicarCupom(subtotal, String(dadosPedido.cupom));
          if (r.erro) {
            await enviarMsg(tel, `😕 O cupom *${dadosPedido.cupom}* não pôde ser aplicado: ${r.erro}`);
          } else if (r.cupom) {
            desconto = Math.min(r.desconto || 0, subtotal); // nunca maior que o subtotal
            cupomAplicado = r.cupom.codigo;
          }
        }

        const taxa = Number(CONFIG.taxaEntrega) || 0;
        const total = Math.max(0, subtotal + taxa - desconto);
        const tempoPreparo = calcularTempoPreparo(itensValidados);

        // `id` DEPOIS do spread: antes, o JSON da IA podia sobrescrever o id
        // gerado pelo counter (colisão de chave única = pedido perdido).
        const pedido = {
          cliente:  String(dadosPedido.cliente).slice(0, 120),
          endereco: String(dadosPedido.endereco).slice(0, 250),
          obs:      typeof dadosPedido.obs === "string" ? dadosPedido.obs.slice(0, 250) : "",
          itens:    itensValidados,
          subtotal: parseFloat(subtotal.toFixed(2)),
          desconto: parseFloat(desconto.toFixed(2)),
          cupom:    cupomAplicado,
          total:    parseFloat(total.toFixed(2)),
          id:       String(counter++).padStart(5, "0"),
          telefone: tel,
          tempoPreparo,
          status:   "novo",
          horario:  new Date().toISOString(),
        };

        // Só confirma ao cliente DEPOIS de persistir. Antes, o cliente recebia
        // "pedido confirmado" e a cozinha nunca via o pedido se o create falhasse.
        const mongoOk = mongoose.connection.readyState === 1;
        if (mongoOk) {
          try {
            await PedidoDB.create(pedido);
          } catch (e) {
            console.error("FALHA AO SALVAR PEDIDO:", e.message, JSON.stringify(pedido));
            await enviarMsg(tel, "😔 Não consegui registrar seu pedido agora. Pode tentar de novo em instantes?");
            counter--; // devolve o numero para nao criar buraco na sequencia
            return;
          }
        } else {
          console.warn("MongoDB offline — pedido salvo apenas em memoria:", pedido.id);
        }
        pedidos.push(pedido);

        // Incrementa o uso do cupom só depois do pedido existir de fato
        if (cupomAplicado) {
          const cupomMem = cupons.find(c => c.codigo === cupomAplicado);
          if (cupomMem) cupomMem.usoAtual = (cupomMem.usoAtual || 0) + 1;
          try { await CupomDB.updateOne({ codigo: cupomAplicado }, { $inc: { usoAtual: 1 } }); }
          catch (e) { console.error("Erro ao incrementar uso do cupom:", e.message); }
        }

        console.log(`📦 Pedido #${pedido.id} — ${pedido.cliente}`);
        await enviarMsg(tel, resposta);
        await enviarMsg(tel, `⏱️ Tempo estimado: *${tempoPreparo} minutos*`);
        if (CONFIG.fidelidade.ativo) {
          const f = await carregarFidelidade(tel);
          const meta = Math.max(1, Number(CONFIG.fidelidade.pedidosParaGanhar) || 1);
          const faltam = meta - (f.pedidosEntregues % meta);
          await enviarMsg(tel, `🏆 Fidelidade: ${f.pedidosEntregues} pedido${f.pedidosEntregues !== 1 ? "s" : ""} entregue${f.pedidosEntregues !== 1 ? "s" : ""}. Faltam *${faltam}* para ganhar ${CONFIG.fidelidade.brinde}!`);
        }
        return;
      }
      await enviarMsg(tel, resposta);
    } catch (err) {
      console.error("Erro ao processar mensagem:", err.message);
      // Antes o cliente ficava sem NENHUMA resposta (mensagem entregue e silencio).
      // Se a ANTHROPIC_KEY expirasse, o bot ficava mudo sem ninguem perceber.
      try {
        await enviarMsg(tel, "😅 Tive uma instabilidade aqui. Pode mandar sua mensagem de novo, por favor?");
      } catch (e2) { console.error("Falha ao avisar cliente sobre o erro:", e2.message); }
      // Remove a ultima mensagem do historico para nao envenenar o contexto
      try { const h = getHist(tel); if (h.length && h[h.length - 1].role === "user") h.pop(); } catch {}
    }
}

async function conectarWhatsApp() {
  // Guarda contra sockets duplicados: reconexao concorrente (close emitido 2x,
  // ou logout + auto-reconnect) criava dois sockets vivos. Os dois handlers
  // processavam a MESMA mensagem do cliente -> duas chamadas a IA -> dois pedidos.
  if (conectandoWhatsApp) {
    console.warn("Conexao WhatsApp ja em andamento, ignorando chamada duplicada");
    return;
  }
  // Em pausa, as reconexoes agendadas nao fazem nada: so o painel retoma
  if (pareamentoPausado) return;
  conectandoWhatsApp = true;
  try {
    // Encerra o socket anterior antes de abrir outro
    if (sock) {
      try { sock.ev.removeAllListeners(); } catch {}
      try { sock.end(undefined); } catch {}
      sock = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();

    // Chaves do Signal em cache na memoria, por cima dos arquivos do auth_info.
    // Sem isso, cada mensagem le e grava chave direto no disco; com 26
    // reinicios num dia a loja de chaves saiu de sincronia com os celulares
    // e o bot passou a receber tudo como "Bad MAC" / "Key used already":
    // conectado, mas sem conseguir ler o que o cliente escreveu.
    const logBaileys = pino({ level: "silent" });
    sock = makeWASocket({
    version,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logBaileys) },
    // Quando uma mensagem nao descriptografa, o Baileys pede reenvio ao
    // celular do cliente; este contador limita as tentativas por mensagem.
    msgRetryCounterCache: criarCacheRetry(),
    printQRInTerminal: false,
    logger: logBaileys,
    browser: ["Imperio Espetos", "Chrome", "1.0.0"],
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      if (janelaDoQrVenceu()) { pausarPareamento(); return; }
      // Uma linha por janela, nao uma por QR (sai um novo a cada 20s)
      if (qrDesde === null) {
        qrDesde = Date.now();
        console.log(`📱 QR Code disponivel no painel (WhatsApp → Mostrar QR Code) por ${Math.round(JANELA_QR_MS / 60000)} min`);
      }
      qrCodeBase64 = await qrcode.toDataURL(qr);
      whatsappStatus = "qr";
      // Esperar alguem escanear nao e falha de conexao: sem zerar aqui, o
      // ciclo normal do QR gastava as 10 tentativas e o servidor desistia,
      // ficando sem QR ate reiniciar.
      reconnectAttempts = 0;
    }

    if (connection === "close") {
      const codigo = lastDisconnect?.error?.output?.statusCode;
      // Sessao que nao volta mais: desligada no celular, expirada ou trocada.
      // Sem arquivar, o Baileys fica tentando restaurar e nunca mostra o QR.
      const sessaoMorta = codigo === DisconnectReason.loggedOut
        || codigo === DisconnectReason.badSession
        || codigo === 401;
      const shouldReconnect = (lastDisconnect?.error instanceof Boom) ? !sessaoMorta : true;
      // O ciclo do QR terminou sem leitura e a janela ja passou: para aqui
      if (!sessaoMorta && janelaDoQrVenceu()) { pausarPareamento(); return; }
      whatsappStatus = "disconnected";
      qrCodeBase64 = null;
      motivoWhatsapp = sessaoMorta
        ? "A sessao do WhatsApp expirou ou foi desconectada no celular"
        : (lastDisconnect?.error?.message || "Conexao fechada");

      if (sessaoMorta) {
        console.log("📱 Sessao invalida (codigo " + codigo + "): arquivando para gerar QR novo");
        arquivarSessaoWhatsapp();
        reconnectAttempts = 0;
        setTimeout(() => { conectarWhatsApp().catch(e => console.error("Falha ao reconectar apos sessao morta:", e.message)); }, 2000);
        return;
      }

      // Sem sessao guardada, ou no meio de uma janela de QR, a conexao existe
      // so para mostrar o QR: volta rapido e sem contar tentativa, senao o QR
      // fica minutos fora do ar.
      if (!temSessaoWhatsapp() || qrDesde !== null) {
        reconnectAttempts = 0;
        motivoWhatsapp = "Aguardando leitura do QR Code";
        setTimeout(() => { conectarWhatsApp().catch(e => console.error("Falha ao reabrir para o QR:", e.message)); }, 4000);
        return;
      }

      if (shouldReconnect && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        reconnectAttempts++;
        // Teto de 60s: com 5min de espera o QR ficava indisponivel por minutos
        // seguidos e quem estava tentando parear via a tela vazia.
        const delay = Math.min(5000 * Math.pow(2, reconnectAttempts - 1), 60000);
        console.log(`🔌 Conexão fechada. Reconectando em ${delay/1000}s (tentativa ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);
        setTimeout(() => { conectarWhatsApp().catch(e => console.error("Falha na reconexao:", e.message)); }, delay);
      } else if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        console.error("❌ Máximo de tentativas de reconexão atingido. Reinicie o servidor.");
      }
    }

    if (connection === "open") {
      console.log("✅ WhatsApp conectado!");
      whatsappStatus = "connected";
      qrCodeBase64 = null;
      motivoWhatsapp = "";
      reconnectAttempts = 0; // reset no sucesso
      retomarPareamento();   // pareou: a janela do QR nao vale mais
    }
    });

    // Recebe mensagens
    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const msg of messages) {
        if (msg.key.fromMe) continue;
        const tel = msg.key.remoteJid?.replace("@s.whatsapp.net", "").replace("@g.us", "");
        if (!tel || msg.key.remoteJid?.endsWith("@g.us")) continue;
        const texto = msg.message?.conversation || msg.message?.extendedTextMessage?.text || msg.message?.imageMessage?.caption;
        if (!texto) continue;

        console.log(`📩 ${tel}: ${texto}`);
        agendarMensagem(tel, texto);   // junta o que vier junto e processa em fila
      }
    });
  } finally {
    conectandoWhatsApp = false;
  }
}

// ── PÁGINA DO QR CODE ─────────────────────────────────────────
app.get("/qrcode", authMiddleware(["dono"]), (req, res) => {
  if (whatsappStatus === "connected") {
    return res.send(`<!DOCTYPE html><html><body style="font-family:sans-serif;text-align:center;padding:50px;background:#f5f5f5">
      <h1 style="color:#075e54">✅ WhatsApp Conectado!</h1>
      <p>O bot está funcionando e pronto para receber pedidos.</p>
      <p style="color:#888">Número conectado com sucesso.</p>
    </body></html>`);
  }
  if (whatsappStatus === "qr" && qrCodeBase64) {
    return res.send(`<!DOCTYPE html><html><head><meta http-equiv="refresh" content="30"></head>
      <body style="font-family:sans-serif;text-align:center;padding:30px;background:#f5f5f5">
      <h1 style="color:#075e54">👑 Império dos Espetos</h1>
      <h2>Escaneie o QR Code com o WhatsApp</h2>
      <p style="color:#555">Abra o WhatsApp → <b>Configurações</b> → <b>Aparelhos conectados</b> → <b>Conectar aparelho</b></p>
      <img src="${qrCodeBase64}" style="width:300px;height:300px;border:4px solid #075e54;border-radius:12px;margin:20px auto;display:block"/>
      <p style="color:#888;font-size:13px">Esta página atualiza automaticamente a cada 30 segundos</p>
      <p style="color:#888;font-size:12px">Status: <b>${whatsappStatus}</b></p>
    </body></html>`);
  }
  return res.send(`<!DOCTYPE html><html><head><meta http-equiv="refresh" content="5"></head>
    <body style="font-family:sans-serif;text-align:center;padding:50px;background:#f5f5f5">
    <h1 style="color:#075e54">👑 Império dos Espetos</h1>
    <h2>⏳ Aguardando QR Code...</h2>
    <p>O servidor está iniciando. Esta página atualiza automaticamente.</p>
    <p style="color:#888;font-size:12px">Status: <b>${whatsappStatus}</b></p>
  </body></html>`);
});

// ── AUTH API ─────────────────────────────────────────────────
// Le os dois PINs fixos (env vars como base, ConfigDB sobrescreve)
// Mongoose enfileira comandos quando o banco esta fora e so desiste depois de
// 10s. Numa tela de login isso vira "erro de conexao" para quem esta no caixa.
// Perguntar o estado da conexao antes evita a espera.
function mongoPronto() {
  return mongoose.connection.readyState === 1;
}

// Sao dois logins, so. A casa decidiu assim em 13/09/2026:
//   9999 -> adm, que e a mesma pessoa do caixa
//   5678 -> garcom, compartilhado por toda a equipe de salao
// Nao existe mais "PIN do caixa" como papel separado.
async function getPinsAdmin() {
  let pins = { dono: process.env.PIN_DONO || "9999", garcom: process.env.PIN_GARCOM || "5678" };
  if (!mongoPronto()) return pins;   // banco fora: usa os PINs do .env na hora
  try {
    const cfg = await ConfigDB.findOne({ chave: "pins" });
    if (cfg?.valor) pins = { ...pins, ...cfg.valor };
  } catch (e) { console.error("Erro ao buscar pins do DB (usando env vars):", e.message); }
  // PIN de caixa gravado antes da mudanca nao vale mais como login proprio
  delete pins.caixa;
  return pins;
}

app.post("/auth/login", loginLimiter, async (req, res) => {
  const { pin } = req.body;
  if (!pin || !/^\d{4}$/.test(pin)) return res.status(400).json({ erro: "PIN deve ter 4 dígitos" });

  // Os dois PINs fixos primeiro: funcionam mesmo com o MongoDB fora
  const pins = await getPinsAdmin();

  if (pin === pins.dono) {
    const token = gerarToken({ role: "dono" });
    return res.json({ token, role: "dono" });
  }
  if (pin === pins.garcom) {
    // Login de salao compartilhado: sem nome, porque e a equipe toda
    const token = gerarToken({ role: "garcom" });
    return res.json({ token, role: "garcom" });
  }

  // Garcom com PIN proprio, se a casa cadastrar algum. Continua valendo:
  // serve para o relatorio por garcom, que o login compartilhado nao da.
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco de dados indisponível. Use o PIN do administrador ou o do salão." });
  try {
    const garcom = await GarcomDB.findOne({ pin, ativo: true }).lean();
    if (garcom) {
      const token = gerarToken({ role: "garcom", nome: garcom.nome, id: garcom._id });
      return res.json({ token, role: "garcom", nome: garcom.nome, id: garcom._id });
    }
  } catch (e) { console.error("Erro ao buscar garçom:", e.message); }

  return res.status(401).json({ erro: "PIN incorreto" });
});

// Renova o login de quem esta com o app aberto. O token vale 8h e, ao vencer
// no meio do servico, o painel recarregava: o tablet do caixa perdia a
// impressora Bluetooth e so voltava pareando de novo.
app.post("/auth/renovar", authMiddleware([]), async (req, res) => {
  const { role, nome, id } = req.user || {};
  if (!role) return res.status(401).json({ erro: "Token inválido" });
  // Garcom com PIN proprio desativado nao renova
  if (id && mongoPronto()) {
    try {
      const garcom = await GarcomDB.findOne({ _id: id, ativo: true }).lean();
      if (!garcom) return res.status(401).json({ erro: "Login desativado" });
    } catch {}
  }
  const payload = { role };
  if (nome) payload.nome = nome;
  if (id) payload.id = id;
  res.json({ token: gerarToken(payload) });
});

app.put("/auth/pins", authMiddleware(["dono"]), async (req, res) => {
  const { dono, garcom } = req.body;
  if (dono && !/^\d{4}$/.test(dono)) return res.status(400).json({ erro: "PIN do administrador deve ter 4 dígitos" });
  if (garcom && !/^\d{4}$/.test(garcom)) return res.status(400).json({ erro: "PIN do salão deve ter 4 dígitos" });
  // Iguais, o login de salao nunca seria alcancado: o do adm casa primeiro
  const novoDono = dono || (await getPinsAdmin()).dono;
  const novoGarcom = garcom || (await getPinsAdmin()).garcom;
  const PIN_EM_USO = "Esse PIN já está sendo utilizado. Escolha outro.";
  if (novoDono === novoGarcom) {
    return res.status(400).json({ erro: PIN_EM_USO });
  }
  try {
    // PIN de um garçom (ativo ou não) também não serve: o login confere o do
    // adm primeiro, e o garçom passaria a entrar como dono.
    for (const p of [dono, garcom].filter(Boolean)) {
      if (await GarcomDB.exists({ pin: p })) return res.status(400).json({ erro: PIN_EM_USO });
    }
    const atual = await ConfigDB.findOne({ chave: "pins" });
    const pins = atual?.valor || {};
    if (dono) pins.dono = dono;
    if (garcom) pins.garcom = garcom;
    delete pins.caixa;   // papel removido
    await ConfigDB.updateOne({ chave: "pins" }, { valor: pins }, { upsert: true });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// ── PEDIDOS API ───────────────────────────────────────────────
// Pedidos de delivery (nome, endereco, valor) sao do caixa, nao do salao.
app.get("/pedidos", authMiddleware(["dono"]), async (req, res) => {
  try {
    const { page = 1, limit = 50 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);
    const lista = await PedidoDB.find().sort({ horario: -1 }).skip(skip).limit(parseInt(limit)).lean();
    res.json(lista);
  } catch (e) {
    console.error("Erro ao buscar pedidos:", e.message);
    res.json(pedidos);
  }
});

app.patch("/pedidos/:id/status", authMiddleware(["dono"]), async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  if (!["novo","preparando","entrega","entregue","cancelado"].includes(status)) return res.status(400).json({ erro: "Status inválido" });
  let pedido = pedidos.find(p => p.id === id);
  try {
    const mudanca = status === "entregue" ? { status, entregueEm: new Date() } : { status };
    const atualizado = await PedidoDB.findOneAndUpdate({ id }, mudanca, { new: true }).lean();
    if (atualizado) pedido = atualizado;
  } catch (e) { console.error("Erro ao atualizar pedido:", e.message); }
  if (!pedido) return res.status(404).json({ erro: "Pedido não encontrado" });
  pedido.status = status;
  // Efeitos colaterais isolados: uma falha de WhatsApp nao pode derrubar o
  // processo nem impedir a resposta HTTP (o status ja foi gravado no banco).
  try { await enviarMsgStatus(pedido, status); }
  catch (e) { console.error("Falha ao enviar msg de status:", e.message); }
  if (status === "entregue") {
    try { await checarFidelidade(pedido); } catch (e) { console.error("Falha na fidelidade:", e.message); }
    try { agendarAvaliacao(pedido); } catch (e) { console.error("Falha ao agendar avaliacao:", e.message); }
  }
  // Delivery: sai do estoque quando vai para a cozinha ("preparando"); se
  // pular direto para entrega/entregue, sai ali. Uma vez só por pedido,
  // mesmo que o status vá e volte.
  if (["preparando", "entrega", "entregue"].includes(status) && !pedido.estoqueBaixado) {
    try {
      await baixarEstoqueVenda(pedido.itens, "pedido:" + id);
      await PedidoDB.updateOne({ id }, { estoqueBaixado: true });
      pedido.estoqueBaixado = true;
    } catch (e) { console.error("Falha na baixa de estoque do delivery:", e.message); }
  }
  if (status === "cancelado") {
    if (timersAvaliacao.has(id)) { clearTimeout(timersAvaliacao.get(id)); timersAvaliacao.delete(id); }
    // Cancelado depois de ir para a cozinha: devolve o que tinha baixado
    if (pedido.estoqueBaixado) {
      try {
        await estornarEstoqueDaVenda("pedido:" + id);
        await PedidoDB.updateOne({ id }, { estoqueBaixado: false });
        pedido.estoqueBaixado = false;
      } catch (e) { console.error("Falha ao estornar estoque do delivery:", e.message); }
    }
  }
  res.json(pedido);
});

// Forma de pagamento do delivery, marcada pelo caixa no cartao do pedido.
// Vazio desmarca. So isso leva o pedido para a soma por forma no fechamento.
app.patch("/pedidos/:id/pagamento", authMiddleware(["dono"]), async (req, res) => {
  const { id } = req.params;
  const pedida = String(req.body?.pagamento ?? "");
  const forma = pedida === "" ? { tipo: "", cartao: "" } : lerFormaPagamento(pedida, req.body?.cartao);
  if (!forma) {
    return res.status(400).json({ erro: "Forma de pagamento invalida: " + pedida });
  }
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco de dados indisponivel" });
  try {
    const atualizado = await PedidoDB.findOneAndUpdate({ id }, { pagamento: forma.tipo, cartao: forma.cartao }, { new: true }).lean();
    if (!atualizado) return res.status(404).json({ erro: "Pedido não encontrado" });
    res.json(atualizado);
  } catch (e) {
    console.error("Erro ao marcar pagamento:", e.message);
    res.status(500).json({ erro: "Erro ao marcar pagamento" });
  }
});

// ── EDITAR PEDIDO (itens) ─────────────────────────────────────
app.put("/pedidos/:id", authMiddleware(["dono"]), async (req, res) => {
  const { id } = req.params;
  const { itens, obs } = req.body;
  if (!itens?.length) return res.status(400).json({ erro: "Itens são obrigatórios" });
  // Valida cada item
  for (const item of itens) {
    if (!item.nome || !item.preco || item.preco <= 0) return res.status(400).json({ erro: "Item inválido: nome e preço obrigatórios" });
    if (!item.qty || item.qty < 1) return res.status(400).json({ erro: `Quantidade inválida para ${item.nome}` });
  }
  try {
    // Atualização atômica — só permite se status for "novo" ou "preparando"
    const pedidoAtual = await PedidoDB.findOne({ id, status: { $in: ["novo", "preparando"] } }).lean();
    if (!pedidoAtual) return res.status(409).json({ erro: "Pedido não encontrado ou já avançou de status" });
    // Recalcula valores
    const subtotal = itens.reduce((s, i) => s + (i.qty || 1) * i.preco, 0);
    let desconto = 0;
    if (pedidoAtual.cupom) {
      const resultado = aplicarCupom(subtotal, pedidoAtual.cupom);
      desconto = resultado.desconto || 0;
    }
    const total = subtotal + CONFIG.taxaEntrega - desconto;
    const tempoPreparo = calcularTempoPreparo(itens);
    const update = {
      itens, subtotal: parseFloat(subtotal.toFixed(2)),
      desconto: parseFloat(desconto.toFixed(2)),
      total: parseFloat(total.toFixed(2)),
      tempoPreparo,
      obs: obs !== undefined ? obs : pedidoAtual.obs,
    };
    const atualizado = await PedidoDB.findOneAndUpdate(
      { id, status: { $in: ["novo", "preparando"] } },
      { $set: update },
      { new: true }
    ).lean();
    if (!atualizado) return res.status(409).json({ erro: "Pedido já avançou de status durante a edição" });
    // Atualiza memória
    const idx = pedidos.findIndex(p => p.id === id);
    if (idx !== -1) pedidos[idx] = { ...pedidos[idx], ...update };
    res.json(atualizado);
  } catch (e) {
    console.error("Erro ao editar pedido:", e.message);
    res.status(500).json({ erro: "Erro ao editar pedido" });
  }
});

// ── WHATSAPP STATUS API ───────────────────────────────────────
app.get("/whatsapp/status", authMiddleware(["dono", "garcom"]), (req, res) =>
  res.json({ status: whatsappStatus, motivo: motivoWhatsapp, temSessao: temSessaoWhatsapp(), pausado: pareamentoPausado }));

// GET /whatsapp/qr — o QR em JSON, para o painel poder ficar consultando
app.get("/whatsapp/qr", authMiddleware(["dono"]), (req, res) => {
  res.json({
    status: whatsappStatus,
    qr: whatsappStatus === "qr" ? qrCodeBase64 : null,
    motivo: motivoWhatsapp,
    temSessao: temSessaoWhatsapp(),   // com sessao guardada, o QR pode nunca nascer
    pausado: pareamentoPausado,       // ninguem leu o QR: so volta por /whatsapp/reconectar
  });
});

// POST /whatsapp/reconectar — zera o contador e abre uma conexao nova.
// Depois de 10 tentativas sem ninguem escanear, o Baileys desistia e so
// voltava com restart do servidor. Isso deixa o dono resolver pelo painel.
app.post("/whatsapp/reconectar", authMiddleware(["dono"]), async (req, res) => {
  if (whatsappStatus === "connected") {
    return res.status(409).json({ erro: "WhatsApp ja esta conectado. Desconecte antes de parear outro numero." });
  }
  // limparSessao: tira da frente a sessao antiga. E o que destrava o caso do
  // QR que nunca aparece — com credencial velha o Baileys nem chega a emitir.
  const limpou = req.body?.limparSessao ? arquivarSessaoWhatsapp() : false;
  retomarPareamento();   // alguem pediu o QR: abre uma janela nova
  motivoWhatsapp = "";
  reconnectAttempts = 0;
  qrCodeBase64 = null;
  whatsappStatus = "disconnected";
  conectarWhatsApp().catch(e => console.error("Falha ao reconectar sob demanda:", e.message));
  res.json({
    ok: true, sessaoLimpa: limpou,
    mensagem: limpou ? "Sessao antiga arquivada. Gerando QR Code novo." : "Gerando QR Code novo. Aguarde alguns segundos.",
  });
});

// Desconectar tem de funcionar mesmo com a conexao ja morta: antes, o
// sock.logout() estourava, o erro subia como 500 e a pasta da sessao ficava
// onde estava — entao o QR nunca vinha, por mais que a dona clicasse.
app.post("/whatsapp/logout", authMiddleware(["dono"]), async (req, res) => {
  try { if (sock) await sock.logout(); } catch (e) { console.warn("Logout do WhatsApp falhou (seguindo assim mesmo):", e.message); }
  try { if (sock) { sock.ev.removeAllListeners(); sock.end(undefined); } } catch {}
  sock = null;
  const arquivada = arquivarSessaoWhatsapp();
  whatsappStatus = "disconnected";
  qrCodeBase64 = null;
  motivoWhatsapp = "Desconectado pelo painel";
  retomarPareamento();
  reconnectAttempts = 0;
  setTimeout(() => { conectarWhatsApp().catch(e => console.error("Falha ao reconectar apos logout:", e.message)); }, 2000);
  res.json({ ok: true, sessaoArquivada: arquivada, message: "Desconectado. Novo QR Code sera gerado." });
});

// ── CUPONS API ────────────────────────────────────────────────
app.get("/cupons", authMiddleware(["dono"]), async (req, res) => { try { const lista = await CupomDB.find().lean(); res.json(lista); } catch (e) { console.error("Erro ao buscar cupons:", e.message); res.json(cupons); } });
app.post("/cupons", authMiddleware(["dono"]), async (req, res) => {
  const { codigo, tipo, valor, usoMax, validade, descricao } = req.body;
  if (!codigo || !tipo || valor === undefined) return res.status(400).json({ erro: "codigo, tipo e valor obrigatórios" });
  const novo = { codigo: codigo.toUpperCase(), tipo, valor: parseFloat(valor), ativo: true, usoMax: usoMax || null, usoAtual: 0, validade: validade || null, descricao: descricao || "" };
  try {
    const existe = await CupomDB.findOne({ codigo: novo.codigo });
    if (existe) return res.status(400).json({ erro: "Código já existe" });
    const criado = await CupomDB.create(novo);
    cupons.push(novo);
    res.status(201).json(criado);
  } catch { cupons.push(novo); res.status(201).json(novo); }
});
app.patch("/cupons/:codigo/ativo", authMiddleware(["dono"]), async (req, res) => {
  const codigo = req.params.codigo.toUpperCase();
  try { await CupomDB.updateOne({ codigo }, { ativo: req.body.ativo }); } catch (e) { console.error("Erro ao atualizar cupom:", e.message); }
  const cupom = cupons.find(c => c.codigo === codigo);
  if (cupom) cupom.ativo = req.body.ativo;
  res.json(cupom || { codigo, ativo: req.body.ativo });
});
app.delete("/cupons/:codigo", authMiddleware(["dono"]), async (req, res) => {
  const codigo = req.params.codigo.toUpperCase();
  try { await CupomDB.deleteOne({ codigo }); } catch (e) { console.error("Erro ao deletar cupom:", e.message); }
  const idx = cupons.findIndex(c => c.codigo === codigo);
  const removido = idx !== -1 ? cupons.splice(idx, 1)[0] : { codigo };
  res.json({ ok: true, removido });
});
app.post("/cupons/validar", authMiddleware(["dono"]), (req, res) => {
  const { codigo, subtotal } = req.body;
  if (typeof codigo !== "string" || !codigo.trim()) return res.status(400).json({ erro: "codigo invalido" });
  const sub = Number(subtotal);
  if (!Number.isFinite(sub) || sub < 0) return res.status(400).json({ erro: "subtotal invalido" });
  res.json(aplicarCupom(sub, codigo));
});

// ── AVALIAÇÕES API ────────────────────────────────────────────
app.get("/avaliacoes", authMiddleware(["dono"]), async (req, res) => {
  try {
    const { page = 1, limit = 50 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);
    const lista = await AvaliacaoDB.find().sort({ horario: -1 }).skip(skip).limit(parseInt(limit)).lean();
    res.json(lista);
  } catch (e) { console.error("Erro ao buscar avaliações:", e.message); res.json(avaliacoes); }
});
app.get("/avaliacoes/resumo", authMiddleware(["dono"]), async (req, res) => {
  try {
    const lista = await AvaliacaoDB.find().lean();
    if (!lista.length) return res.json({ media: 0, total: 0, distribuicao: {} });
    const media = lista.reduce((s, a) => s + a.nota, 0) / lista.length;
    const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    lista.forEach(a => dist[a.nota]++);
    res.json({ media: parseFloat(media.toFixed(1)), total: lista.length, distribuicao: dist });
  } catch {
    if (!avaliacoes.length) return res.json({ media: 0, total: 0, distribuicao: {} });
    const media = avaliacoes.reduce((s, a) => s + a.nota, 0) / avaliacoes.length;
    res.json({ media: parseFloat(media.toFixed(1)), total: avaliacoes.length, distribuicao: {} });
  }
});

// ── FIDELIDADE API ────────────────────────────────────────────
app.get("/fidelidade", authMiddleware(["dono"]), async (req, res) => {
  try {
    const lista = await FidelidadeDB.find().lean();
    const result = await Promise.all(lista.map(async f => {
      const pedido = await PedidoDB.findOne({ telefone: f.telefone }).sort({ horario: -1 }).lean();
      return { ...f, cliente: pedido?.cliente || f.telefone };
    }));
    res.json(result);
  } catch {
    const lista = [...fidelidadeClientes.entries()].map(([tel, f]) => ({ telefone: tel, ...f }));
    res.json(lista);
  }
});

// ── CARDÁPIO API ──────────────────────────────────────────────
app.get("/cardapio", authMiddleware(["dono", "garcom"]), (req, res) => res.json(CARDAPIO));
// Preço vindo do painel ("12.5", 12.5, "12,50"): número finito, não negativo
function lerPreco(v) {
  // Campo apagado chega como null/"" (NaN vira null no JSON): não é preço zero
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const n = typeof v === "string" ? parseFloat(v.trim().replace(",", ".")) : Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}
// Quantidade de estoque digitada ("4,7", "4.7", 4.7) -> número ou NaN
const lerQtd = (v) => (typeof v === "string" ? parseFloat(v.trim().replace(",", ".")) : Number(v));

app.post("/cardapio", authMiddleware(["dono"]), async (req, res) => {
  const categoria = String(req.body.categoria || "").trim();
  const nome = String(req.body.nome || "").trim();
  const preco = lerPreco(req.body.preco);
  if (!categoria || !nome || preco === null) return res.status(400).json({ erro: "categoria, nome e preço (número) são obrigatórios" });
  if (CARDAPIO.some(i => i.nome.toLowerCase() === nome.toLowerCase())) return res.status(409).json({ erro: `Já existe um item chamado "${nome}"` });
  const tempo = parseInt(req.body.tempoPreparo);
  const item = { id: nextItemId++, categoria, nome, preco, tempoPreparo: Number.isFinite(tempo) && tempo >= 0 ? tempo : 10, ativo: true, obs: req.body.obs ? String(req.body.obs).trim() : null };
  try { await CardapioDB.create(item); }
  catch (e) {
    console.error("Erro ao criar item no cardápio:", e.message);
    return res.status(500).json({ erro: "Não foi possível gravar o item no banco. Tente de novo." });
  }
  CARDAPIO.push(item);
  await ligarEstoquePorNome();
  res.status(201).json(item);
});
app.put("/cardapio/:id", authMiddleware(["dono"]), async (req, res) => {
  const id = parseInt(req.params.id);
  const idx = CARDAPIO.findIndex(i => i.id === id);
  if (idx === -1) return res.status(404).json({ erro: "Item não encontrado" });
  // Apenas campos permitidos
  const allowed = ["categoria", "nome", "preco", "tempoPreparo", "ativo", "obs", "fiscal", "variacaoRotulo", "variacoes", "montarCom", "montarRotulo"];
  const update = {};
  for (const key of allowed) { if (req.body[key] !== undefined) update[key] = req.body[key]; }
  // Nome e categoria em branco, ou preço que não é número, quebravam a venda
  // (item "R$ NaN" no cardápio). Recusa em vez de gravar.
  if (update.nome !== undefined) {
    update.nome = String(update.nome || "").trim();
    if (!update.nome) return res.status(400).json({ erro: "O nome do item não pode ficar em branco" });
    if (CARDAPIO.some(i => i.id !== id && i.nome.toLowerCase() === update.nome.toLowerCase())) return res.status(409).json({ erro: `Já existe um item chamado "${update.nome}"` });
  }
  if (update.categoria !== undefined) {
    update.categoria = String(update.categoria || "").trim();
    if (!update.categoria) return res.status(400).json({ erro: "A categoria não pode ficar em branco" });
  }
  if (update.preco !== undefined) {
    update.preco = lerPreco(update.preco);
    if (update.preco === null) return res.status(400).json({ erro: "Preço inválido" });
  }
  if (update.tempoPreparo !== undefined) {
    const t = parseInt(update.tempoPreparo);
    update.tempoPreparo = Number.isFinite(t) && t >= 0 ? t : (CARDAPIO[idx].tempoPreparo ?? 10);
  }
  if (update.ativo !== undefined) update.ativo = update.ativo === true || update.ativo === "true";
  if (update.obs !== undefined) update.obs = update.obs ? String(update.obs).trim().slice(0, 200) : null;
  if (update.variacoes !== undefined) {
    if (!Array.isArray(update.variacoes)) return res.status(400).json({ erro: "variacoes deve ser uma lista" });
    if (update.variacoes.length > 30) return res.status(400).json({ erro: "Maximo de 30 variacoes por item" });
    const limpas = [];
    for (const v of update.variacoes) {
      const nome = typeof v?.nome === "string" ? v.nome.trim() : "";
      const preco = Number(v?.preco);
      if (!nome) return res.status(400).json({ erro: "Toda variacao precisa de um nome" });
      if (!Number.isFinite(preco) || preco < 0) return res.status(400).json({ erro: "Preco invalido na variacao \"" + nome + "\"" });
      if (limpas.some(x => x.nome.toLowerCase() === nome.toLowerCase())) {
        return res.status(400).json({ erro: "Variacao repetida: " + nome });
      }
      limpas.push({ nome, preco: parseFloat(preco.toFixed(2)) });
    }
    update.variacoes = limpas;
  }
  if (update.montarCom !== undefined) {
    if (!Array.isArray(update.montarCom)) return res.status(400).json({ erro: "montarCom deve ser uma lista de categorias" });
    update.montarCom = [...new Set(update.montarCom.map(c => String(c || "").trim()).filter(Boolean))].slice(0, 15);
  }
  if (update.montarRotulo !== undefined) {
    update.montarRotulo = typeof update.montarRotulo === "string" ? update.montarRotulo.trim().slice(0, 40) : "";
  }
  if (update.variacaoRotulo !== undefined) {
    update.variacaoRotulo = typeof update.variacaoRotulo === "string" ? update.variacaoRotulo.trim().slice(0, 40) : "";
  }
  if (update.fiscal !== undefined) {
    const f = update.fiscal && typeof update.fiscal === "object" ? update.fiscal : {};
    update.fiscal = {
      ncm:     typeof f.ncm     === "string" ? f.ncm.trim()     : "",
      cfop:    typeof f.cfop    === "string" ? f.cfop.trim()    : "",
      csosn:   typeof f.csosn   === "string" ? f.csosn.trim()   : "",
      cest:    typeof f.cest    === "string" ? f.cest.trim()    : "",
      origem:  typeof f.origem  === "string" ? f.origem.trim()  : "0",
      unidade: typeof f.unidade === "string" ? f.unidade.trim() : "UN",
    };
  }
  const nomeAntigo = CARDAPIO[idx].nome;
  CARDAPIO[idx] = { ...CARDAPIO[idx], ...update, id };
  try { await CardapioDB.updateOne({ id }, { $set: update }); }
  catch (e) {
    console.error("Erro ao atualizar cardápio:", e.message);
    return res.status(500).json({ erro: "Não foi possível gravar no banco. Tente de novo." });
  }
  // O estoque se liga ao item pelo NOME. Renomear o item sem avisar o estoque
  // deixava a baixa automática parada em silêncio.
  if (update.nome && update.nome !== nomeAntigo) { await renomearNoEstoque(nomeAntigo, update.nome); await ligarEstoquePorNome(); }
  res.json(CARDAPIO[idx]);
});
app.patch("/cardapio/:id/ativo", authMiddleware(["dono"]), async (req, res) => {
  const id = parseInt(req.params.id);
  const item = CARDAPIO.find(i => i.id === id);
  if (!item) return res.status(404).json({ erro: "Item não encontrado" });
  const ativo = req.body.ativo === true || req.body.ativo === "true";   // "false" (texto) era verdadeiro
  item.ativo = ativo;
  try { await CardapioDB.updateOne({ id }, { ativo }); } catch (e) { console.error("Erro ao toggle cardápio:", e.message); }
  res.json(item);
});
app.delete("/cardapio/:id", authMiddleware(["dono"]), async (req, res) => {
  const id = parseInt(req.params.id);
  const idx = CARDAPIO.findIndex(i => i.id === id);
  if (idx === -1) return res.status(404).json({ erro: "Item não encontrado" });
  const [removido] = CARDAPIO.splice(idx, 1);
  try { await CardapioDB.deleteOne({ id }); } catch (e) { console.error("Erro ao deletar item cardápio:", e.message); }
  // Tira o vínculo do estoque com um item que não existe mais
  await renomearNoEstoque(removido.nome, null);
  res.json({ ok: true, removido });
});

// Item do estoque SEM vínculo e com o MESMO nome de um produto do cardápio
// fica ligado a ele (pedido do usuário, 21/10/2026: o "Suco de Laranja 200ml"
// do estoque estava solto, não baixava na venda nem dava custo aos donos).
// Nunca troca um vínculo escolhido, nem liga a produto que já tem estoque.
const nomeComparavel = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase().replace(/\s+/g, " ");
async function ligarEstoquePorNome() {
  if (!mongoPronto()) return [];
  try {
    const todos = await EstoqueDB.find({ ativo: { $ne: false } }).lean();
    const ocupados = new Set(todos.flatMap(e => (e.cardapioNomes || []).map(nomeComparavel)));
    const ligados = [];
    for (const e of todos) {
      if ((e.cardapioNomes || []).length) continue;
      const item = CARDAPIO.find(c => nomeComparavel(c.nome) === nomeComparavel(e.nome));
      if (!item || ocupados.has(nomeComparavel(item.nome))) continue;
      const r = await EstoqueDB.updateOne({ _id: e._id, $or: [{ cardapioNomes: { $size: 0 } }, { cardapioNomes: { $exists: false } }] }, { $set: { cardapioNomes: [item.nome] } });
      if (r.modifiedCount) { ocupados.add(nomeComparavel(item.nome)); ligados.push(`${e.nome} -> ${item.nome}`); }
    }
    if (ligados.length) console.log("Estoque ligado ao cardápio pelo nome:", ligados.join("; "));
    return ligados;
  } catch (e) { console.error("Erro ao ligar estoque pelo nome:", e.message); return []; }
}

// Atualiza o vínculo estoque->cardápio quando o item muda de nome (ou some)
async function renomearNoEstoque(nomeAntigo, nomeNovo) {
  if (!mongoPronto() || !nomeAntigo) return;
  try {
    const ligados = await EstoqueDB.find({ cardapioNomes: { $elemMatch: { $regex: `^${nomeAntigo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } } });
    for (const est of ligados) {
      const nomes = est.cardapioNomes.filter(n => n.toLowerCase() !== nomeAntigo.toLowerCase());
      if (nomeNovo && !nomes.some(n => n.toLowerCase() === nomeNovo.toLowerCase())) nomes.push(nomeNovo);
      est.cardapioNomes = nomes;
      await est.save();
    }
  } catch (e) { console.error("Erro ao atualizar vínculo do estoque:", e.message); }
}

// ── CONFIG API ────────────────────────────────────────────────
app.get("/config", authMiddleware(["dono", "garcom"]), (req, res) => res.json(CONFIG));
async function salvarConfig() { try { await ConfigDB.updateOne({ chave: "config" }, { valor: CONFIG }, { upsert: true }); } catch (e) { console.error("Erro ao salvar config:", e.message); } }
// ── Validadores de config ────────────────────────────────────
function numOr(valor, atual, { min = 0, max = Infinity } = {}) {
  const n = Number(valor);
  if (!Number.isFinite(n) || n < min || n > max) return atual; // mantem o valor antigo se invalido
  return n;
}

const HORA_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
function sanearHorario(entrada, atual) {
  const out = { ...atual };
  for (const [dia, h] of Object.entries(entrada || {})) {
    if (!/^[0-6]$/.test(String(dia)) || !h || typeof h !== "object") continue;
    const base = atual?.[dia] || { aberto: false, abertura: "18:00", fechamento: "23:00" };
    out[dia] = {
      aberto: h.aberto === true || h.aberto === "true",
      abertura:   HORA_RE.test(h.abertura)   ? h.abertura   : base.abertura,
      fechamento: HORA_RE.test(h.fechamento) ? h.fechamento : base.fechamento,
    };
  }
  return out;
}

app.put("/config", authMiddleware(["dono"]), async (req, res) => {
  const b = req.body || {};
  const novo = { ...CONFIG };

  // Campos simples
  if (typeof b.nomeEstabelecimento === "string") novo.nomeEstabelecimento = b.nomeEstabelecimento.slice(0, 120);
  if (typeof b.nomeAgente === "string")          novo.nomeAgente          = b.nomeAgente.slice(0, 60);

  // Numericos — invalido mantem o valor anterior (evita NaN quebrando o bot)
  if (b.taxaEntrega      !== undefined) novo.taxaEntrega      = numOr(b.taxaEntrega,      CONFIG.taxaEntrega,      { max: 999 });
  if (b.tempoEntregaMin  !== undefined) novo.tempoEntregaMin  = numOr(b.tempoEntregaMin,  CONFIG.tempoEntregaMin,  { min: 1, max: 600 });
  if (b.tempoEntregaMax  !== undefined) novo.tempoEntregaMax  = numOr(b.tempoEntregaMax,  CONFIG.tempoEntregaMax,  { min: 1, max: 600 });

  // "Zona de entrega" (entregaCEP) e "modo evento" sairam do painel em 11/2026:
  // o primeiro nunca foi usado pelo bot e o segundo a casa pediu para tirar.
  // O que ja estava gravado continua no banco, so nao e mais lido.

  // Blocos que antes eram DESCARTADOS silenciosamente
  if (b.horarioFuncionamento && typeof b.horarioFuncionamento === "object") {
    novo.horarioFuncionamento = sanearHorario(b.horarioFuncionamento, CONFIG.horarioFuncionamento);
  }

  if (b.mensagensAutomaticas && typeof b.mensagensAutomaticas === "object") {
    novo.mensagensAutomaticas = { ...CONFIG.mensagensAutomaticas, ...b.mensagensAutomaticas };
    novo.mensagensAutomaticas.ativo = b.mensagensAutomaticas.ativo !== false;
  }

  if (b.fidelidade && typeof b.fidelidade === "object") {
    novo.fidelidade = { ...CONFIG.fidelidade, ...b.fidelidade };
    novo.fidelidade.ativo = b.fidelidade.ativo !== false;
    // min 1: zero causava divisao por zero -> "Faltam NaN para ganhar"
    novo.fidelidade.pedidosParaGanhar = numOr(b.fidelidade.pedidosParaGanhar, CONFIG.fidelidade.pedidosParaGanhar, { min: 1, max: 999 });
  }

  if (b.avaliacao && typeof b.avaliacao === "object") {
    novo.avaliacao = { ...CONFIG.avaliacao, ...b.avaliacao };
    novo.avaliacao.ativo = b.avaliacao.ativo !== false;
    // max 1440 (24h): acima de ~24.8 dias estoura o int32 do setTimeout e dispara na hora
    novo.avaliacao.delayMinutos = numOr(b.avaliacao.delayMinutos, CONFIG.avaliacao.delayMinutos, { min: 1, max: 1440 });
  }

  CONFIG = novo;
  await salvarConfig();
  res.json(CONFIG);
});
app.put("/config/horario", authMiddleware(["dono"]), async (req, res) => { CONFIG.horarioFuncionamento = { ...CONFIG.horarioFuncionamento, ...req.body }; await salvarConfig(); res.json(CONFIG.horarioFuncionamento); });
app.put("/config/mensagens", authMiddleware(["dono"]), async (req, res) => { CONFIG.mensagensAutomaticas = { ...CONFIG.mensagensAutomaticas, ...req.body }; await salvarConfig(); res.json(CONFIG.mensagensAutomaticas); });
app.put("/config/fidelidade", authMiddleware(["dono"]), async (req, res) => { CONFIG.fidelidade = { ...CONFIG.fidelidade, ...req.body }; await salvarConfig(); res.json(CONFIG.fidelidade); });
app.put("/config/avaliacao", authMiddleware(["dono"]), async (req, res) => { CONFIG.avaliacao = { ...CONFIG.avaliacao, ...req.body }; await salvarConfig(); res.json(CONFIG.avaliacao); });
app.get("/config/status-loja", (req, res) => res.json({ aberto: estaAberto(), proximaAbertura: proximaAbertura() }));


// ── VENDAS SALÃO API ─────────────────────────────────────────
// Vendas e faturamento sao do dono. O login do salao (5678) nao recebe.
app.get("/vendas-salao", authMiddleware(["dono"]), async (req, res) => {
  try {
    // Vai ate quando fecharem o caixa. Se a dona chegar as 10h para conferir a
    // noite passada, os numeros ainda estao aqui.
    // Banco fora do ar NAO e "lista vazia": o painel troca a lista dele pela
    // nossa, e um [] aqui zeraria o caixa na tela ate o banco voltar.
    if (!mongoPronto()) return res.status(503).json({ erro: "Banco de dados indisponivel" });
    const { inicio } = await periodoAbertoDoCaixa();
    const lista = await VendaSalaoDB.find({ fechamento: { $gte: inicio } }).sort({ fechamento: -1 }).lean();
    res.json(lista);
  } catch (e) { res.status(503).json({ erro: "Falha ao consultar vendas: " + e.message }); }
});
// Cortesia: quantas unidades de cada item a casa deu. Fica no próprio item
// (it.cortesia, inteiro entre 1 e a quantidade) e o valor é recalculado aqui,
// pelo preço do item: o servidor não confia num valor mandado pronto.
function normalizarCortesia(itens) {
  let valor = 0;
  const limpos = (Array.isArray(itens) ? itens : []).map(it => {
    if (!it || typeof it !== "object" || it.cortesia === undefined) return it;
    const { cortesia, ...resto } = it;
    const qtd = Number(it.qty) || 1;
    const k = Math.min(qtd, Math.max(0, Math.floor(Number(cortesia) || 0)));
    if (!k) return resto;
    valor += k * (Number(it.preco) || 0);
    return { ...resto, cortesia: k };
  });
  return { itens: limpos, cortesia: parseFloat(valor.toFixed(2)) };
}

// Confere que subtotal - cortesia - desconto = total. Sem isso da para mandar
// um total menor que os itens e o faturamento do dia nao fecha com a comanda.
function normalizarDesconto(body, cortesia = 0) {
  const total = Number(body.total) || 0;
  const subtotal = Number(body.subtotal) > 0 ? Number(body.subtotal) : total;
  const desconto = Number(body.desconto) || 0;

  if (desconto < 0) return { erro: "Desconto negativo" };
  if (cortesia > subtotal + 0.02) return { erro: "Cortesia maior que o valor da comanda" };
  if (desconto > subtotal - cortesia + 0.005) return { erro: "Desconto maior que o valor da comanda" };
  if (Math.abs((subtotal - cortesia - desconto) - total) > 0.02) {
    const menos = (cortesia > 0 ? " menos cortesia (R$ " + cortesia.toFixed(2) + ")" : "") + " menos desconto (R$ " + desconto.toFixed(2) + ")";
    return { erro: "Subtotal (R$ " + subtotal.toFixed(2) + ")" + menos + " nao bate com o total (R$ " + total.toFixed(2) + ")" };
  }
  const tipos = ["percentual", "valor", "total"];
  return {
    subtotal: parseFloat(subtotal.toFixed(2)),
    // So aparece quando houve: na correcao de venda antiga, um "cortesia: 0"
    // novo entraria na trilha como se alguem tivesse mexido nele
    ...(cortesia > 0 ? { cortesia: parseFloat(cortesia.toFixed(2)) } : {}),
    desconto: parseFloat(desconto.toFixed(2)),
    descontoTipo: desconto > 0 && tipos.includes(body.descontoTipo) ? body.descontoTipo : "",
    descontoInfo: desconto > 0 ? String(body.descontoInfo || "").slice(0, 60) : "",
  };
}

// A gorjeta entra DEPOIS do desconto e nao mexe no total da venda.
// O teto de 100% do valor da comanda existe para pegar dedo errado: digitar
// 500 no lugar de 5 furaria o caixa no sentido contrario.
function normalizarGorjeta(body) {
  const total = Number(body.total) || 0;   // ja liquido de desconto
  const gorjeta = Number(body.gorjeta) || 0;

  if (gorjeta < 0) return { erro: "Gorjeta negativa" };
  if (gorjeta > total) {
    return { erro: "Gorjeta (R$ " + gorjeta.toFixed(2) + ") maior que a propria comanda (R$ " + total.toFixed(2) + "). Confira o valor." };
  }
  const tipos = ["percentual", "valor", "recebido"];
  return {
    gorjeta: parseFloat(gorjeta.toFixed(2)),
    gorjetaTipo: gorjeta > 0 && tipos.includes(body.gorjetaTipo) ? body.gorjetaTipo : "",
    gorjetaInfo: gorjeta > 0 ? String(body.gorjetaInfo || "").slice(0, 60) : "",
  };
}

const FORMAS_PAGAMENTO = ["pix", "cartao", "dinheiro"];
// Credito e debito vao separados na nota fiscal (contadora, 27/11/2026). Para
// o caixa os dois continuam sendo "cartao", entao a forma gravada segue
// "cartao" e a modalidade vai ao lado. O painel manda "credito"/"debito".
const MODALIDADES_CARTAO = ["credito", "debito"];

// "credito" -> { tipo: "cartao", cartao: "credito" }; forma invalida -> null.
// "cartao" sem modalidade continua valendo (pedido e venda antigos).
function lerFormaPagamento(tipo, cartao) {
  if (MODALIDADES_CARTAO.includes(tipo)) return { tipo: "cartao", cartao: tipo };
  if (tipo === "cartao") return { tipo: "cartao", cartao: MODALIDADES_CARTAO.includes(cartao) ? cartao : "" };
  if (FORMAS_PAGAMENTO.includes(tipo)) return { tipo, cartao: "" };
  return null;
}

// Aceita o formato antigo (pagamento: "pix") e o novo (pagamentos: [{tipo, valor}]).
// Devolve { pagamento, pagamentos } ou { erro }.
function normalizarPagamento(body) {
  const devolvido = Math.max(0, Number(body.dinheiroDevolvido) || 0);
  const r = pagamentosDoCorpo(body, devolvido);
  if (r.erro || !(devolvido > 0)) return r;
  // O troco em dinheiro sai do que foi passado no cartão/Pix
  const eletronico = r.pagamentos.filter(p => p.tipo !== "dinheiro").reduce((s, p) => s + p.valor, 0);
  if (eletronico + 0.005 < devolvido) return { erro: "Troco em dinheiro só vale quando o cliente passa a mais no cartão ou no Pix" };
  return r;
}
function pagamentosDoCorpo(body, devolvido) {
  // O cliente paga a comanda MAIS a gorjeta (mais o troco em dinheiro que
  // leva de volta) — e e isso que o caixa confere contra a maquininha e o
  // extrato do pix.
  const total = (Number(body.total) || 0) + (Number(body.gorjeta) || 0) + devolvido;
  const lista = Array.isArray(body.pagamentos) ? body.pagamentos : null;

  if (!lista || !lista.length) {
    const forma = lerFormaPagamento(body.pagamento, body.cartao);
    if (!forma) return { erro: "Forma de pagamento invalida" };
    return { pagamento: forma.tipo, pagamentos: [{ ...forma, valor: parseFloat(total.toFixed(2)) }] };
  }

  const limpa = [];
  for (const p of lista) {
    const forma = lerFormaPagamento(p?.tipo, p?.cartao);
    if (!forma) return { erro: "Forma de pagamento invalida: " + p?.tipo };
    const v = Number(p.valor);
    if (!Number.isFinite(v) || v <= 0) return { erro: "Valor invalido no pagamento em " + p.tipo };
    limpa.push({ ...forma, valor: parseFloat(v.toFixed(2)) });
  }

  // Tolerancia de 2 centavos: divisao por 3 nao fecha exato
  const soma = limpa.reduce((acc, p) => acc + p.valor, 0);
  if (Math.abs(soma - total) > 0.02) {
    // Com gorjeta, dizer so "o total" confunde: o caixa olha a comanda e acha
    // que bate. Mostra a conta inteira.
    const gorj = Number(body.gorjeta) || 0;
    const detalhe = gorj > 0 || devolvido > 0
      ? "comanda R$ " + (Number(body.total) || 0).toFixed(2) + (gorj > 0 ? " + gorjeta R$ " + gorj.toFixed(2) : "") +
        (devolvido > 0 ? " + troco em dinheiro R$ " + devolvido.toFixed(2) : "") + " = R$ " + total.toFixed(2)
      : "R$ " + total.toFixed(2);
    return { erro: "A soma dos pagamentos (R$ " + soma.toFixed(2) + ") nao bate com o valor a pagar (" + detalhe + ")" };
  }

  // Dois lancamentos na mesma forma viram um (credito e debito nao se juntam)
  const agrupado = [];
  for (const p of limpa) {
    const ex = agrupado.find(x => x.tipo === p.tipo && x.cartao === p.cartao);
    if (ex) ex.valor = parseFloat((ex.valor + p.valor).toFixed(2));
    else agrupado.push({ ...p });
  }
  return { pagamento: agrupado.length === 1 ? agrupado[0].tipo : "misto", pagamentos: agrupado };
}

// Troco em dinheiro de quem passou a mais no cartão/Pix. O teto pega dedo
// errado (500 no lugar de 5). Que ele caiba no que foi pago no cartão/Pix,
// quem confere é o normalizarPagamento.
function normalizarDevolvido(body) {
  const v = Number(body.dinheiroDevolvido) || 0;
  if (v < 0) return { erro: "Troco em dinheiro negativo" };
  if (v > 1000) return { erro: "Troco em dinheiro acima de R$ 1.000,00. Confira o valor." };
  return { dinheiroDevolvido: parseFloat(v.toFixed(2)) };
}
// Na nota, o troco em dinheiro não é venda: sai dos pagamentos eletrônicos
// (do maior para o menor) antes de ir para o provedor.
function tirarDevolvido(pagamentos, devolvido) {
  let resto = Math.round(devolvido * 100);
  const lista = (pagamentos || []).map(p => ({ ...p, c: Math.round((Number(p.valor) || 0) * 100) }));
  for (const p of lista.filter(x => x.tipo !== "dinheiro").sort((a, b) => b.c - a.c)) {
    const tira = Math.min(resto, p.c);
    p.c -= tira; resto -= tira;
    if (!resto) break;
  }
  return lista.filter(p => p.c > 0).map(({ c, ...p }) => ({ ...p, valor: c / 100 }));
}

// Troco: o cliente entregou X em dinheiro; a parte em dinheiro da comanda e
// Y; troco = X - Y. O servidor refaz a conta. Entregar menos que a parte em
// dinheiro nao fecha: e dedo errado no caixa.
function normalizarTroco(body, pagamentos) {
  const recebido = Number(body.recebidoDinheiro) || 0;
  if (recebido <= 0) return { recebidoDinheiro: 0, troco: 0 };
  if (recebido > 100000) return { erro: "Valor recebido em dinheiro fora do razoavel" };
  const emDinheiro = (pagamentos || []).filter(p => p.tipo === "dinheiro").reduce((s, p) => s + (Number(p.valor) || 0), 0);
  if (emDinheiro <= 0) return { recebidoDinheiro: 0, troco: 0 };   // sem dinheiro na comanda, nao ha troco
  // Valor menor que a parte em dinheiro e digitacao errada no campo de apoio.
  // Perder a venda por causa disso e pior do que ficar sem o troco anotado.
  if (recebido + 0.005 < emDinheiro) return { recebidoDinheiro: 0, troco: 0 };
  return { recebidoDinheiro: parseFloat(recebido.toFixed(2)), troco: parseFloat((recebido - emDinheiro).toFixed(2)) };
}

app.post("/vendas-salao", authMiddleware(["dono"]), async (req, res) => {
  const { itens, total } = req.body;
  if (!itens?.length) return res.status(400).json({ erro: "Itens são obrigatórios" });

  const cort = normalizarCortesia(itens);
  // Total zero só quando TUDO foi cortesia (e sem desconto por cima)
  const tudoCortesia = cort.cortesia > 0 && Number(total) === 0;
  if (!tudoCortesia && (!total || total <= 0)) return res.status(400).json({ erro: "Total inválido" });

  const desc = normalizarDesconto(req.body, cort.cortesia);
  if (desc.erro) return res.status(400).json({ erro: desc.erro });
  if (tudoCortesia && (desc.desconto > 0 || Math.abs(desc.subtotal - cort.cortesia) > 0.02)) {
    return res.status(400).json({ erro: "Total inválido. Para não cobrar nada, marque todos os itens como cortesia." });
  }

  const gor = normalizarGorjeta(req.body);
  if (gor.erro) return res.status(400).json({ erro: gor.erro });

  const dev = normalizarDevolvido(req.body);
  if (dev.erro) return res.status(400).json({ erro: dev.erro });
  if (tudoCortesia && dev.dinheiroDevolvido > 0) return res.status(400).json({ erro: "Comanda toda em cortesia não tem troco em dinheiro" });

  // Comanda toda em cortesia: ninguém pagou nada, não há forma de pagamento
  const pag = tudoCortesia ? { pagamento: "cortesia", pagamentos: [] } : normalizarPagamento(req.body);
  if (pag.erro) return res.status(400).json({ erro: pag.erro });

  const trc = normalizarTroco(req.body, pag.pagamentos);
  if (trc.erro) return res.status(400).json({ erro: trc.erro });

  // O que fazer com a mesa depois da venda (opcional; painel antigo nao manda)
  const lib = req.body.liberarMesa;
  let liberar = null;
  if (lib && typeof lib === "object") {
    const mesaId = Number(lib.mesaId);
    if (!Number.isFinite(mesaId) || mesaId !== Number(req.body.mesa)) return res.status(400).json({ erro: "Mesa da venda nao confere" });
    if (!["mesa", "comanda", "parcial"].includes(lib.modo)) return res.status(400).json({ erro: "Modo de fechamento invalido" });
    const scIds = Array.isArray(lib.scIds) ? lib.scIds.map(Number).filter(Number.isFinite) : [];
    if (lib.modo !== "mesa" && !scIds.length) return res.status(400).json({ erro: "Informe a comanda paga" });
    liberar = { mesaId, modo: lib.modo, scIds };
  }

  try {
    const { liberarMesa: _ignorar, rodadasPagas: _rodadas, ...corpo } = req.body;
    const venda = await VendaSalaoDB.create({
      ...corpo, itens: cort.itens, cortesia: cort.cortesia, ...desc, ...gor, dinheiroDevolvido: dev.dinheiroDevolvido,
      pagamento: pag.pagamento, pagamentos: pag.pagamentos,
      recebidoDinheiro: trc.recebidoDinheiro, troco: trc.troco,
    });
    const resposta = venda.toObject();
    let antes = null;
    if (liberar) {
      // A venda ja esta gravada; se a mesa falhar, o painel cai no caminho antigo
      try {
        const m = await liberarMesaAposVenda(liberar, venda.itens, req.user?.nome || req.user?.role || "");
        if (m) { resposta.mesaAtualizada = { versao: m.versao, dados: m.dados }; antes = m.antes; }
      } catch (e) {
        console.error("Venda gravada, mas a mesa nao foi liberada:", e.message);
        resposta.mesaErro = e.message;
        antes = (await MesaSalaoDB.findOne({ dataStr: diaOperacional(), mesaId: liberar.mesaId }).lean().catch(() => null))?.dados || null;
      }
    }
    // Estoque: o que foi para a cozinha já saiu; aqui sai só o resto
    await baixarNoFechamento(req.body.itens, antes, liberar, String(venda._id), "venda", rodadasPagasDo(req.body, liberar));
    res.status(201).json(resposta);
  }
  catch (e) { res.status(500).json({ erro: e.message }); }
});

// Tira da mesa o que acabou de ser pago, sobre a versao mais nova dela.
// Se outro aparelho gravar no meio, le de novo e reaplica.
async function liberarMesaAposVenda({ mesaId, modo, scIds }, pagos, quem) {
  const dataStr = diaOperacional();
  for (let tentativa = 0; tentativa < 6; tentativa++) {
    const atual = await MesaSalaoDB.findOne({ dataStr, mesaId }).lean();
    if (!atual) return null;   // mesa nao esta no servidor hoje: o painel resolve
    const dados = aplicarPagamentoNaMesa(atual.dados, { modo, scIds }, pagos);
    const novo = await MesaSalaoDB.findOneAndUpdate(
      { dataStr, mesaId, versao: atual.versao },
      { $set: { dados, porQuem: quem }, $inc: { versao: 1 } },
      { new: true }
    ).lean();
    if (novo) {
      if (modo === "parcial") await acertarRodadasRestantes(novo.dados);
      return { versao: novo.versao, dados: novo.dados, antes: atual.dados };
    }
  }
  throw new Error("A mesa foi alterada varias vezes seguidas; tente de novo");
}
// PUT /vendas-salao/:id — corrige uma venda ja fechada.
// So o que costuma sair errado no balcao: forma de pagamento, desconto,
// gorjeta, mesa e nome. ITENS ficam de fora de proposito: mexer neles exige
// refazer a baixa de estoque, e nesse caso o certo e excluir e lancar de novo.
app.put("/vendas-salao/:id", authMiddleware(["dono"]), async (req, res) => {
  const { motivo } = req.body || {};
  // Banco fora e id malformado sao coisas diferentes: engolir os dois no
  // mesmo catch faria uma queda do Mongo aparecer como "id invalido".
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco indisponivel. Tente de novo em instantes." });
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Id invalido" });

  let venda;
  try {
    venda = await VendaSalaoDB.findById(req.params.id).lean();
  } catch (e) {
    console.error("Erro ao carregar venda para correcao:", e.message);
    return res.status(500).json({ erro: "Erro ao carregar a venda" });
  }
  if (!venda) return res.status(404).json({ erro: "Venda nao encontrada" });

  // Nota ja autorizada esta na SEFAZ: mudar valor aqui deixa os dois
  // registros divergentes. Tem que cancelar a nota primeiro.
  if (venda.notaFiscalStatus === "autorizada") {
    return res.status(409).json({ erro: "Essa venda ja tem nota fiscal autorizada. Cancele a nota antes de corrigir a venda." });
  }
  // Em processamento a nota pode ja estar autorizada na SEFAZ com o valor antigo
  if (venda.notaFiscalStatus === "processando") {
    return res.status(409).json({ erro: "A nota fiscal desta venda esta em processamento. Use \"Consultar\" na nota antes de corrigir a venda." });
  }

  // O subtotal e a cortesia vêm da venda: os itens nao mudam, entao eles nao mudam.
  const subtotal = Number(venda.subtotal) > 0 ? Number(venda.subtotal) : Number(venda.total) || 0;
  const cortesia = Number(venda.cortesia) || 0;
  const novo = {};
  // Comanda toda em cortesia: não há valor nem pagamento para corrigir,
  // só a mesa e o nome
  if (venda.pagamento !== "cortesia") {
    const desconto = req.body.desconto !== undefined ? Number(req.body.desconto) || 0 : Number(venda.desconto) || 0;
    const total = parseFloat((subtotal - cortesia - desconto).toFixed(2));
    if (total <= 0) return res.status(400).json({ erro: "Desconto deixaria a venda em zero ou negativa" });

    const corpo = {
      ...venda,
      ...req.body,
      subtotal, desconto, total,
      gorjeta: req.body.gorjeta !== undefined ? Number(req.body.gorjeta) || 0 : Number(venda.gorjeta) || 0,
    };

    const desc = normalizarDesconto(corpo, cortesia);
    if (desc.erro) return res.status(400).json({ erro: desc.erro });
    const gor = normalizarGorjeta(corpo);
    if (gor.erro) return res.status(400).json({ erro: gor.erro });
    const dev = normalizarDevolvido(corpo);
    if (dev.erro) return res.status(400).json({ erro: dev.erro });
    corpo.dinheiroDevolvido = dev.dinheiroDevolvido;
    const pag = normalizarPagamento(corpo);
    if (pag.erro) return res.status(400).json({ erro: pag.erro });

    // O total entra junto: antes so o desconto mudava e a venda ficava com o
    // total velho (24/11 e 26/11/2026: R$ 2 e R$ 1 a mais no faturamento, e a
    // nota recusava "pagamentos menores que o valor da nota")
    Object.assign(novo, desc, gor, { total, pagamento: pag.pagamento, pagamentos: pag.pagamentos });
    // Só entra quando mudou: venda antiga não tem o campo e a trilha diria
    // que alguém mexeu nele
    if (dev.dinheiroDevolvido !== (Number(venda.dinheiroDevolvido) || 0)) novo.dinheiroDevolvido = dev.dinheiroDevolvido;
  }
  if (typeof req.body.cliente === "string") novo.cliente = req.body.cliente.trim().slice(0, 120);
  if (req.body.mesa !== undefined) {
    const m = parseInt(req.body.mesa);
    if (!Number.isFinite(m) || m < 0) return res.status(400).json({ erro: "Mesa invalida" });
    novo.mesa = m;
  }

  // Guarda so o que realmente mudou, para a trilha nao virar lixo
  const antes = {};
  for (const k of Object.keys(novo)) {
    if (JSON.stringify(venda[k]) !== JSON.stringify(novo[k])) antes[k] = venda[k];
  }
  if (!Object.keys(antes).length) return res.json({ ok: true, semMudanca: true, venda });

  try {
    const atualizada = await VendaSalaoDB.findByIdAndUpdate(
      req.params.id,
      {
        $set: novo,
        $push: { edicoes: { quando: new Date(), por: req.user?.nome || req.user?.role || "", motivo: String(motivo || "").slice(0, 200), antes } },
      },
      { new: true }
    ).lean();
    console.log(`Venda ${req.params.id} corrigida por ${req.user?.nome || req.user?.role}: ${Object.keys(antes).join(", ")}`);
    res.json({ ok: true, venda: atualizada, alterou: Object.keys(antes) });
  } catch (e) {
    console.error("Erro ao corrigir venda:", e.message);
    res.status(500).json({ erro: "Erro ao salvar a correcao" });
  }
});

app.delete("/vendas-salao/:id", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco indisponivel. Tente de novo em instantes." });
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Id invalido" });
  try {
    const venda = await VendaSalaoDB.findById(req.params.id).lean();
    if (!venda) return res.status(404).json({ erro: "Venda nao encontrada" });
    // Mesma razao do PUT: a nota ja esta na SEFAZ.
    if (venda.notaFiscalStatus === "autorizada") {
      return res.status(409).json({ erro: "Essa venda ja tem nota fiscal autorizada. Cancele a nota antes de excluir a venda." });
    }
    if (venda.notaFiscalStatus === "processando") {
      return res.status(409).json({ erro: "A nota fiscal desta venda esta em processamento. Use \"Consultar\" na nota antes de excluir a venda." });
    }
    await VendaSalaoDB.findByIdAndDelete(req.params.id);
    // Devolve ao estoque o que esta venda tinha baixado. Antes a quantidade
    // ficava descontada de uma venda que não existia mais.
    const devolvido = await estornarEstoqueDaVenda(String(req.params.id));
    console.log(`Venda ${req.params.id} (Mesa ${venda.mesa}, R$ ${Number(venda.total).toFixed(2)}) excluida por ${req.user?.nome || req.user?.role}; estoque devolvido em ${devolvido} item(ns)`);
    res.json({ ok: true, estoqueDevolvido: devolvido });
  }
  catch (e) { res.status(500).json({ erro: e.message }); }
});

// Desfaz as baixas de estoque ligadas a uma venda (ou pedido) apagada
async function estornarEstoqueDaVenda(vendaId) {
  let n = 0;
  try {
    const movs = await MovEstoqueDB.find({ vendaId, tipo: "saida" }).lean();
    for (const mov of movs) {
      const est = await EstoqueDB.findById(mov.estoqueId);
      if (est) {
        const nova = (Number.isFinite(est.quantidade) ? est.quantidade : 0) + Math.abs(mov.quantidade || 0);
        await EstoqueDB.findByIdAndUpdate(est._id, { quantidade: nova, alertaEnviado: nova > est.minimo ? false : est.alertaEnviado });
      }
      await MovEstoqueDB.findByIdAndDelete(mov._id);
      n++;
    }
  } catch (e) { console.error("Erro ao estornar estoque da venda:", e.message); }
  return n;
}
app.get("/vendas-salao/historico", authMiddleware(["dono"]), async (req, res) => {
  try {
    const { de, ate } = req.query;
    const filtro = {};
    if (de) filtro.fechamento = { $gte: new Date(de) };
    if (ate) filtro.fechamento = { ...filtro.fechamento, $lte: new Date(ate) };
    const lista = await VendaSalaoDB.find(filtro).sort({ fechamento: -1 }).lean();
    res.json(lista);
  } catch { res.json([]); }
});

// ── ESTOQUE — BAIXA AUTOMÁTICA ────────────────────────────────
// Itens -> { estoqueId: quantidade } em estoque/baixa.js (lanche baixa o pão
// e cada espeto; vínculo pelo nome base do cardápio).
async function baixarEstoqueVenda(itens, vendaId, motivo = "venda") {
  if (!itens?.length) return;
  try {
    const estoques = await EstoqueDB.find({ ativo: true }).lean();
    await baixarMapa(mapaDaBaixa(itens, estoques), vendaId, motivo);
  } catch (e) { console.error("Erro na baixa de estoque:", e.message); }
}

// Tira { estoqueId: quantidade } do estoque. Não fica negativo: registra e
// devolve o que saiu de fato (estornar não devolve mais do que saiu).
async function baixarMapa(mapa, vendaId, motivo) {
  const saiu = {};
  for (const [id, desconto] of Object.entries(mapa || {})) {
    if (!(desconto > 0)) continue;
    const est = await EstoqueDB.findById(id).lean();
    if (!est) continue;
    const atual = Number.isFinite(est.quantidade) ? est.quantidade : 0;
    const novaQtd = Math.max(0, atual - desconto);
    await EstoqueDB.findByIdAndUpdate(est._id, { quantidade: novaQtd });
    saiu[id] = Math.min(desconto, atual);
    await MovEstoqueDB.create({ estoqueId: est._id, estoqueNome: est.nome, tipo: "saida", quantidade: saiu[id], motivo, vendaId });
    await alertaEstoqueMinimo(est, novaQtd);
  }
  return saiu;
}

// Devolve { estoqueId: quantidade } (item tirado de uma rodada já baixada)
async function devolverMapa(mapa, vendaId, motivo) {
  for (const [id, q] of Object.entries(mapa || {})) {
    if (!(q > 0)) continue;
    const est = await EstoqueDB.findById(id).lean();
    if (!est) continue;
    const nova = (Number.isFinite(est.quantidade) ? est.quantidade : 0) + q;
    await EstoqueDB.findByIdAndUpdate(est._id, { quantidade: nova });
    await MovEstoqueDB.create({ estoqueId: est._id, estoqueNome: est.nome, tipo: "entrada", quantidade: q, motivo, vendaId });
    await alertaEstoqueMinimo(est, nova);
  }
}

// ── BAIXA NA HORA DA COZINHA ─────────────────────────────────
// Pedido da dona (17/10/2026): o item sai do estoque quando vai para a
// cozinha (ou é lançado na conta), não no fechamento. Roda a cada mesa
// gravada: rodada nova baixa; rodada que o dono editou acerta a diferença.
const motivoRodada = (mesaId, dados) => (dados?.tipo === "funcionarios" ? "consumo da equipe · cozinha" : `cozinha · mesa ${mesaId}`);
async function baixarRodadas(mesaId, dados) {
  const rodadas = rodadasComId(dados);
  if (!rodadas.length) return;
  try {
    const feitas = await BaixaRodadaDB.find({ chave: { $in: rodadas.map(r => r.id) } }).lean();
    const porChave = new Map(feitas.map(f => [f.chave, f]));
    const precisa = rodadas.filter(r => !porChave.has(r.id) || (r.editadoEm || null) !== (porChave.get(r.id).editadoEm || null));
    if (!precisa.length) return;
    const estoques = await EstoqueDB.find({ ativo: true }).lean();
    for (const r of precisa) {
      const pedido = mapaDaBaixa(r.itens, estoques);
      const vendaId = "rodada:" + r.id;
      const ja = porChave.get(r.id);
      if (!ja) {
        // Reserva a rodada antes de baixar: se outro aparelho chegou junto, só um passa
        try { await BaixaRodadaDB.create({ chave: r.id, mesa: mesaId, pedido, baixado: {}, editadoEm: r.editadoEm || null }); }
        catch (e) { if (e.code === 11000) continue; throw e; }
        const saiu = await baixarMapa(pedido, vendaId, motivoRodada(mesaId, dados));
        await BaixaRodadaDB.updateOne({ chave: r.id }, { baixado: saiu });
        continue;
      }
      // Rodada editada pelo dono: o que entrou sai, o que saiu da comanda volta
      const trava = await BaixaRodadaDB.findOneAndUpdate({ chave: r.id, editadoEm: ja.editadoEm ?? null }, { editadoEm: r.editadoEm || null, pedido }, { new: true }).lean();
      if (!trava) continue;
      const dif = diferencaMapas(pedido, ja.pedido);
      const baixado = { ...(ja.baixado || {}) };
      const sai = {}, volta = {};
      for (const [k, d] of Object.entries(dif)) {
        if (d > 0) sai[k] = d;
        else { const q = Math.min(-d, baixado[k] || 0); if (q > 0) volta[k] = q; }
      }
      const saiu = await baixarMapa(sai, vendaId, motivoRodada(mesaId, dados) + " (acréscimo)");
      await devolverMapa(volta, vendaId, `devolvido: tirado da comanda · mesa ${mesaId}`);
      for (const [k, q] of Object.entries(saiu)) baixado[k] = (baixado[k] || 0) + q;
      for (const [k, q] of Object.entries(volta)) baixado[k] = Math.max(0, (baixado[k] || 0) - q);
      await BaixaRodadaDB.updateOne({ chave: r.id }, { baixado });
    }
  } catch (e) { console.error("Erro na baixa de estoque da cozinha:", e.message); }
}

// Pagamento parcial tira itens de uma rodada já baixada: o que ficou nela
// passa a ser a referência, para uma edição depois não devolver o que foi pago.
async function acertarRodadasRestantes(dados) {
  const rodadas = rodadasComId(dados);
  if (!rodadas.length) return;
  try {
    const estoques = await EstoqueDB.find({ ativo: true }).lean();
    await Promise.all(rodadas.map(r => BaixaRodadaDB.updateOne({ chave: r.id }, { pedido: mapaDaBaixa(r.itens, estoques) })));
  } catch (e) { console.error("Erro ao acertar rodadas:", e.message); }
}

// Fechamento (venda ou consumo da equipe): baixa só o que ainda não saiu.
// `antes` = a mesa como estava no servidor quando o pagamento foi aplicado;
// sem ela (painel antigo, mesa fora do servidor), baixa tudo, como antes.
// `rodadasPagas` = ids das rodadas que o aparelho está pagando (comanda ou
// mesa inteira): teto contra baixar de novo o que já saiu na cozinha
// (tetoDoFechamento, estoque/baixa.js — Caixa Direto, 17/11/2026).
async function baixarNoFechamento(itens, antes, liberar, vendaId, motivo, rodadasPagas = []) {
  if (!itens?.length) return;
  let pendentes = itens;
  if (antes && liberar) {
    try {
      const ids = rodadasComId(antes).map(r => r.id);
      const feitas = ids.length ? new Set((await BaixaRodadaDB.find({ chave: { $in: ids } }).select("chave").lean()).map(f => f.chave)) : new Set();
      pendentes = itensSemBaixa(antes, liberar, itens, (id) => feitas.has(id));
    } catch (e) { console.error("Erro ao separar o que já baixou:", e.message); }
  }
  try {
    const estoques = await EstoqueDB.find({ ativo: true }).lean();
    let mapa = mapaDaBaixa(pendentes, estoques);
    if (rodadasPagas.length && Object.keys(mapa).length) {
      const pedidos = (await BaixaRodadaDB.find({ chave: { $in: rodadasPagas } }).select("pedido").lean()).map(f => f.pedido);
      const { mapa: comTeto, evitado } = tetoDoFechamento(mapa, mapaDaBaixa(itens, estoques), pedidos);
      if (Object.keys(evitado).length) {
        const nomes = Object.entries(evitado).map(([id, q]) => `${q}x ${estoques.find(e => String(e._id) === id)?.nome || id}`).join(", ");
        console.log(`Fechamento ${vendaId}: não baixou de novo ${nomes} (já tinha saído na cozinha; a mesa do servidor não batia com a do aparelho)`);
      }
      mapa = comTeto;
    }
    await baixarMapa(mapa, vendaId, motivo);
  } catch (e) { console.error("Erro na baixa de estoque:", e.message); }
}
// Ids das rodadas pagas, só quando a comanda ou a mesa inteira é fechada
// (no pagamento parcial nem todo item das rodadas está sendo pago)
function rodadasPagasDo(body, liberar) {
  if (!liberar || liberar.modo === "parcial" || !Array.isArray(body?.rodadasPagas)) return [];
  return [...new Set(body.rodadasPagas.map(x => String(x || "").trim()).filter(x => x && x.length <= 60))].slice(0, 300);
}

// Avisa no WhatsApp quando o item chega ao mínimo (uma vez) e rearma o aviso
// quando ele volta para cima do mínimo. Vale para venda e para perda.
async function alertaEstoqueMinimo(est, novaQtd) {
  try {
    if (novaQtd <= est.minimo && !est.alertaEnviado) {
      await EstoqueDB.findByIdAndUpdate(est._id, { alertaEnviado: true });
      const unid = est.tipo === "chopp" ? "litros" : est.unidade;
      const msg = `⚠️ *Estoque Baixo — Império dos Espetos*\n\n` +
        `📦 *${est.nome}*\n` +
        `Quantidade atual: *${novaQtd.toFixed(est.tipo === "chopp" ? 1 : 0)} ${unid}*\n` +
        `Estoque mínimo: *${est.minimo} ${unid}*\n\n` +
        `Por favor, verifique o estoque! 🚨`;
      if (est.alertaTelefone) await enviarMsg(est.alertaTelefone, msg);
    }
    if (novaQtd > est.minimo && est.alertaEnviado) {
      await EstoqueDB.findByIdAndUpdate(est._id, { alertaEnviado: false });
    }
  } catch (e) { console.error("Erro no alerta de estoque:", e.message); }
}

// ── ESTOQUE API ───────────────────────────────────────────────
app.get("/estoque", authMiddleware(["dono"]), async (req, res) => {
  try {
    const lista = await EstoqueDB.find({ ativo: true }).sort({ nome: 1 }).lean();
    res.json(lista);
  } catch { res.json([]); }
});

// GET /estoque/saldos — quantas unidades de cada produto do cardápio ainda
// dá para vender, para aparecer na comanda (pedido da dona, 23/11/2026: "para
// não acabar vendendo algo que não tenha"). O garçom também vê, por isso só
// sai a quantidade: nada de custo, margem ou fornecedor.
// Chave = nome do cardápio em minúsculas. Mesmo vínculo da baixa
// (estoque/baixa.js: o primeiro item ativo com o nome em cardapioNomes), e
// unidades = saldo ÷ consumo por venda (chopp: litros ÷ litros do copo).
app.get("/estoque/saldos", authMiddleware(["dono", "garcom"]), async (req, res) => {
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco indisponivel" });
  try {
    const ests = await EstoqueDB.find({ ativo: true }).select("cardapioNomes quantidade minimo consumoPorVenda").lean();
    const saldos = {};
    for (const e of ests) {
      const consumo = Number(e.consumoPorVenda) > 0 ? Number(e.consumoPorVenda) : 1;
      for (const n of e.cardapioNomes || []) {
        const k = String(n || "").trim().toLowerCase();
        if (!k || k in saldos) continue;
        saldos[k] = {
          disponivel: Math.floor((Number(e.quantidade) || 0) / consumo + 1e-9),
          minimo: Math.floor((Number(e.minimo) || 0) / consumo + 1e-9),
        };
      }
    }
    res.json({ saldos, em: new Date().toISOString() });
  } catch (e) {
    console.error("Erro ao ler saldos do estoque:", e.message);
    res.status(500).json({ erro: "Erro ao ler o estoque" });
  }
});

app.post("/estoque", authMiddleware(["dono"]), async (req, res) => {
  const { nome, unidade, quantidade, minimo, cardapioNomes, consumoPorVenda, tipo, capacidadeBarril, alertaTelefone, custoPorUnidade, margemDesejada, precoVendaAtual, categoria } = req.body;
  if (!nome) return res.status(400).json({ erro: "nome é obrigatório" });
  try {
    const item = await EstoqueDB.create({
      nome, unidade: unidade || "un",
      categoria: String(categoria || "").trim().slice(0, 40),
      quantidade: parseFloat(quantidade) || 0,
      minimo: parseFloat(minimo) || 0,
      cardapioNomes: cardapioNomes || [],
      consumoPorVenda: parseFloat(consumoPorVenda) || 1,
      tipo: tipo || "normal",
      capacidadeBarril: parseFloat(capacidadeBarril) || 0,
      alertaTelefone: alertaTelefone || "",
      // Formador de preço preenchido no cadastro: antes era descartado aqui e
      // a dona precisava abrir o item e digitar tudo de novo.
      custoPorUnidade: numOr(custoPorUnidade, 0, LIMITES_ESTOQUE.custoPorUnidade),
      margemDesejada: numOr(margemDesejada, 0, LIMITES_ESTOQUE.margemDesejada),
      precoVendaAtual: numOr(precoVendaAtual, 0, LIMITES_ESTOQUE.precoVendaAtual),
      ativo: true,
    });
    if (!item.cardapioNomes.length && (await ligarEstoquePorNome()).length) return res.status(201).json(await EstoqueDB.findById(item._id).lean());
    res.status(201).json(item);
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// Excluir movimentação (deve vir ANTES das rotas com :id para não conflitar)
app.delete("/estoque/movimentacoes/:movId", authMiddleware(["dono"]), async (req, res) => {
  try {
    const mov = await MovEstoqueDB.findById(req.params.movId).lean();
    if (!mov) return res.status(404).json({ erro: "Movimentação não encontrada" });
    if (mov.producaoId) return res.status(400).json({ erro: "Esta movimentação é de uma produção: desfaça a produção inteira em Estoque → Produção" });
    if (String(mov.vendaId || "").startsWith("rodada:")) return res.status(400).json({ erro: "Esta movimentação é de um pedido da mesa: para devolver, tire o item da comanda (ou use Ajustar)" });
    const estorno = mov.tipo === "entrada" ? -mov.quantidade
                  : mov.tipo === "saida"   ?  Math.abs(mov.quantidade)
                  : mov.tipo === "perda"   ?  Math.abs(mov.baixado ?? mov.quantidade)
                  : -mov.quantidade;
    const est = await EstoqueDB.findById(mov.estoqueId);
    if (est) {
      await EstoqueDB.findByIdAndUpdate(est._id, {
        quantidade: Math.max(0, est.quantidade + estorno),
        alertaEnviado: false,
      });
    }
    await MovEstoqueDB.findByIdAndDelete(req.params.movId);
    res.json({ ok: true, estorno });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// Relatório geral de consumo (deve vir ANTES de :id para não conflitar)
app.get("/estoque/relatorio/consumo", authMiddleware(["dono"]), async (req, res) => {
  try {
    const { de, ate } = req.query;
    const filtro = { tipo: "saida" };
    if (de || ate) {
      filtro.horario = {};
      if (de) filtro.horario.$gte = new Date(de);
      if (ate) filtro.horario.$lte = new Date(ate);
    }
    const movs = await MovEstoqueDB.find(filtro).sort({ horario: -1 }).lean();
    const porItem = {};
    movs.forEach(m => {
      if (!porItem[m.estoqueNome]) porItem[m.estoqueNome] = { nome: m.estoqueNome, total: 0, movs: 0 };
      porItem[m.estoqueNome].total += Math.abs(m.quantidade);
      porItem[m.estoqueNome].movs += 1;
    });
    res.json(Object.values(porItem).sort((a, b) => b.total - a.total));
  } catch { res.json([]); }
});

// Campos numéricos do estoque: só entra número finito dentro do limite;
// valor inválido é ignorado (mantém o que estava). Antes o corpo ia direto
// ao banco, e um "Infinity" ou texto virava erro 500 ou lixo gravado.
const LIMITES_ESTOQUE = {
  quantidade: { min: 0, max: 1e7 }, minimo: { min: 0, max: 1e7 }, consumoPorVenda: { min: 0.0001, max: 1e5 },
  capacidadeBarril: { min: 0, max: 1e5 }, custoPorUnidade: { min: 0, max: 1e6 }, margemDesejada: { min: 0, max: 99 }, precoVendaAtual: { min: 0, max: 1e6 },
};
function sanitizarEstoque(body) {
  const out = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (k === "_id" || k === "__v" || k === "criadoEm") continue;
    if (LIMITES_ESTOQUE[k]) {
      const n = numOr(v, null, LIMITES_ESTOQUE[k]);
      if (n !== null) out[k] = n;
    } else if (k === "categoria") out[k] = String(v || "").trim().slice(0, 40);
    else out[k] = v;
  }
  return out;
}

app.put("/estoque/:id", authMiddleware(["dono"]), async (req, res) => {
  try {
    // O saldo só muda por entrada, ajuste, perda, produção ou venda, que deixam
    // movimentação. Antes, editar o custo ou o mínimo regravava a quantidade
    // que a tela tinha lido ao abrir e desfazia as baixas da noite.
    const { quantidade: _saldo, alertaEnviado: _alerta, ...campos } = req.body || {};
    const item = await EstoqueDB.findByIdAndUpdate(req.params.id, sanitizarEstoque(campos), { new: true, runValidators: true }).lean();
    if (!item) return res.status(404).json({ erro: "Item não encontrado" });
    if (!(item.cardapioNomes || []).length && (await ligarEstoquePorNome()).length) return res.json(await EstoqueDB.findById(item._id).lean());
    res.json(item);
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

app.delete("/estoque/:id", authMiddleware(["dono"]), async (req, res) => {
  try {
    await EstoqueDB.findByIdAndUpdate(req.params.id, { ativo: false });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// Entrada de mercadoria
app.post("/estoque/:id/entrada", authMiddleware(["dono"]), async (req, res) => {
  const { motivo } = req.body;
  const quantidade = lerQtd(req.body.quantidade);
  if (!Number.isFinite(quantidade) || quantidade <= 0 || quantidade > 1e7) return res.status(400).json({ erro: "quantidade inválida" });
  try {
    const est = await EstoqueDB.findById(req.params.id);
    if (!est) return res.status(404).json({ erro: "Item não encontrado" });
    const novaQtd = (Number.isFinite(est.quantidade) ? est.quantidade : 0) + quantidade;
    await EstoqueDB.findByIdAndUpdate(est._id, {
      quantidade: novaQtd,
      alertaEnviado: novaQtd > est.minimo ? false : est.alertaEnviado,
    });
    await MovEstoqueDB.create({
      estoqueId: est._id, estoqueNome: est.nome,
      tipo: "entrada", quantidade,
      motivo: motivo || "entrada mercadoria",
    });
    res.json({ quantidade: novaQtd });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// ── PRODUÇÃO ─────────────────────────────────────────────────
// Matéria-prima vira produto pronto: os ingredientes saem do estoque, o
// produto entra e passa a ter o custo desta produção. Só o adm (9999).
app.post("/estoque/producao", authMiddleware(["dono"]), async (req, res) => {
  const v = validarProducao(req.body, lerQtd, (id) => mongoose.Types.ObjectId.isValid(id));
  if (v.erro) return res.status(400).json({ erro: v.erro });
  try {
    const ids = [v.produtoId, ...v.insumos.map(i => i.estoqueId)];
    const docs = await EstoqueDB.find({ _id: { $in: ids }, ativo: { $ne: false } }).lean();
    const porId = Object.fromEntries(docs.map(d => [String(d._id), d]));
    const produto = porId[v.produtoId];
    if (!produto) return res.status(404).json({ erro: "Produto não encontrado no estoque" });
    if (v.insumos.some(i => !porId[i.estoqueId])) return res.status(404).json({ erro: "Ingrediente não encontrado no estoque" });
    const custo = custoDaProducao(v.insumos, porId, v.quantidade);
    // O estoque não fica negativo: guarda o que saiu de fato, para desfazer certo
    const insumos = custo.linhas.map(l => {
      const est = porId[l.estoqueId];
      const antes = Number.isFinite(est.quantidade) ? est.quantidade : 0;
      return { estoqueId: est._id, nome: est.nome, unidade: unidadeDe(est), quantidade: l.quantidade, baixado: Math.min(l.quantidade, antes), antes, custoUnitario: l.custoUnitario };
    });
    const reg = await ProducaoDB.create({
      produto: { estoqueId: produto._id, nome: produto.nome, unidade: unidadeDe(produto), quantidade: v.quantidade, custoUnitario: custo.custoUnitario, custoAnterior: Number(produto.custoPorUnidade) || 0 },
      insumos, custoTotal: custo.custoTotal, semCusto: custo.semCusto, observacao: v.observacao,
      criadoPor: req.user?.nome || req.user?.role || "",
    });
    for (const i of insumos) {
      const nova = Math.max(0, i.antes - i.quantidade);
      await EstoqueDB.findByIdAndUpdate(i.estoqueId, { quantidade: nova });
      if (i.baixado > 0) await MovEstoqueDB.create({ estoqueId: i.estoqueId, estoqueNome: i.nome, tipo: "saida", quantidade: i.baixado, motivo: `produção: ${produto.nome}`, producaoId: reg._id });
      await alertaEstoqueMinimo(porId[String(i.estoqueId)], nova);
    }
    const novaQtd = (Number.isFinite(produto.quantidade) ? produto.quantidade : 0) + v.quantidade;
    const upd = { quantidade: novaQtd };
    if (custo.custoUnitario != null) upd.custoPorUnidade = custo.custoUnitario;
    await EstoqueDB.findByIdAndUpdate(produto._id, upd);
    await MovEstoqueDB.create({ estoqueId: produto._id, estoqueNome: produto.nome, tipo: "entrada", quantidade: v.quantidade, motivo: "produção", producaoId: reg._id });
    await alertaEstoqueMinimo(produto, novaQtd);
    res.status(201).json({
      ...reg.toObject(),
      produtoQuantidade: novaQtd,
      faltou: insumos.filter(i => i.baixado < i.quantidade).map(i => ({ nome: i.nome, unidade: i.unidade, tinha: i.antes, usado: i.quantidade })),
    });
  } catch (e) {
    console.error("Erro ao lançar produção:", e.message);
    res.status(500).json({ erro: "Erro ao lançar a produção" });
  }
});

// GET /estoque/producao?semana=|mes=|ano=|de=&ate= — produções do período,
// por produto, com custo médio e rendimento de cada ingrediente
app.get("/estoque/producao", authMiddleware(["dono"]), async (req, res) => {
  const per = periodoDaConsulta(req.query);
  if (!per) return res.status(400).json({ erro: "Informe semana=AAAA-MM-DD, mes=AAAA-MM, ano=AAAA ou de/ate" });
  try {
    const lista = await ProducaoDB.find({ data: { $gte: per.inicio, $lt: per.fim } }).sort({ data: -1 }).lean();
    res.json({ ...resumoProducoes(lista), agrupar: per.agrupar, inicio: per.inicio, fim: per.fim, lista });
  } catch (e) {
    console.error("Erro ao listar produções:", e.message);
    res.status(500).json({ erro: "Erro ao listar as produções" });
  }
});

// A última produção de um produto: o painel repete os ingredientes e
// sugere as quantidades pela proporção da última vez
app.get("/estoque/producao/ultima/:produtoId", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.produtoId)) return res.status(400).json({ erro: "Produto inválido" });
  try {
    const ult = await ProducaoDB.findOne({ "produto.estoqueId": req.params.produtoId }).sort({ data: -1 }).lean();
    res.json({ ultima: ult || null });
  } catch (e) { res.status(500).json({ erro: "Erro ao buscar a última produção" }); }
});

// Desfazer: os ingredientes voltam e o produto sai (o que já foi vendido
// não volta: o produto fica em 0 e a resposta diz quanto faltou). O custo
// anterior do produto volta se esta era a produção mais recente dele.
app.delete("/estoque/producao/:id", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Produção inválida" });
  try {
    const reg = await ProducaoDB.findById(req.params.id).lean();
    if (!reg) return res.status(404).json({ erro: "Produção não encontrada" });
    for (const i of reg.insumos || []) {
      if (!(i.baixado > 0)) continue;
      const est = await EstoqueDB.findById(i.estoqueId).lean();
      if (!est) continue;
      const nova = (Number.isFinite(est.quantidade) ? est.quantidade : 0) + i.baixado;
      await EstoqueDB.findByIdAndUpdate(est._id, { quantidade: nova });
      await alertaEstoqueMinimo(est, nova);
    }
    let semSaldo = 0;
    const prod = await EstoqueDB.findById(reg.produto.estoqueId).lean();
    if (prod) {
      const atual = Number.isFinite(prod.quantidade) ? prod.quantidade : 0;
      const retirar = Math.min(atual, reg.produto.quantidade);
      semSaldo = Math.round((reg.produto.quantidade - retirar) * 10000) / 10000;
      const upd = { quantidade: atual - retirar };
      const maisNova = await ProducaoDB.exists({ "produto.estoqueId": reg.produto.estoqueId, data: { $gt: reg.data } });
      if (reg.produto.custoUnitario != null && !maisNova && Number(prod.custoPorUnidade) === reg.produto.custoUnitario) upd.custoPorUnidade = reg.produto.custoAnterior || 0;
      await EstoqueDB.findByIdAndUpdate(prod._id, upd);
      await alertaEstoqueMinimo(prod, upd.quantidade);
    }
    await MovEstoqueDB.deleteMany({ producaoId: reg._id });
    await ProducaoDB.findByIdAndDelete(reg._id);
    console.log(`Produção desfeita por ${req.user?.nome || req.user?.role}: ${reg.produto.quantidade} ${reg.produto.unidade} de ${reg.produto.nome}`);
    res.json({ ok: true, semSaldo });
  } catch (e) {
    console.error("Erro ao desfazer produção:", e.message);
    res.status(500).json({ erro: "Erro ao desfazer a produção" });
  }
});

// ── PERDAS ────────────────────────────────────────────────────
// Espeto que caiu no chão, queimou, estragou: sai do estoque sem ser venda
// e fica registrado com o motivo e o custo, para a dona ver quanto perde.
app.post("/estoque/:id/perda", authMiddleware(["dono"]), async (req, res) => {
  const quantidade = lerQtd(req.body.quantidade);
  const motivo = String(req.body.motivo || "").trim().slice(0, 80) || "Perda";
  const descricao = String(req.body.descricao || "").trim().slice(0, 200);
  if (!Number.isFinite(quantidade) || quantidade <= 0 || quantidade > 1e6) return res.status(400).json({ erro: "Informe a quantidade perdida" });
  if (motivo === "Outro" && !descricao) return res.status(400).json({ erro: "Escreva o que aconteceu" });
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Item inválido" });
  try {
    const est = await EstoqueDB.findById(req.params.id);
    if (!est || est.ativo === false) return res.status(404).json({ erro: "Item não encontrado" });
    const atual = Number.isFinite(est.quantidade) ? est.quantidade : 0;
    const novaQtd = Math.max(0, atual - quantidade);
    await EstoqueDB.findByIdAndUpdate(est._id, { quantidade: novaQtd });
    // Registra a perda inteira (é o que interessa no relatório), mas guarda
    // quanto saiu de fato do saldo para desfazer certo.
    const mov = await MovEstoqueDB.create({
      estoqueId: est._id, estoqueNome: est.nome, tipo: "perda",
      quantidade, baixado: Math.min(quantidade, atual), motivo, descricao,
      custoUnitario: Number(est.custoPorUnidade) || 0,
    });
    await alertaEstoqueMinimo(est, novaQtd);
    res.status(201).json({ ok: true, quantidade: novaQtd, movimento: mov });
  } catch (e) {
    console.error("Erro ao lançar perda:", e.message);
    res.status(500).json({ erro: "Erro ao lançar a perda" });
  }
});

// GET /relatorio/itens?dia=|semana=|mes=|ano=|de=&ate= — item por item do
// período (pedido da dona, 24/10/2026): vendido no salão e no delivery
// (quantidade e valor pelo preço do item na comanda, antes de desconto),
// consumo da equipe, perdas e o total que saiu, com o dia a dia (hora a hora
// no dia; mês a mês no ano). Perda de item que não é vendido por unidade
// (frango em kg, chopp em litros) fica numa linha própria, na unidade dele.
//
// Para bater com a movimentação do estoque (Daiane, 18/11/2026: "a kafta no
// relatório fala 9 e na movimentação são 13"):
//   • o dia vai das 06:00 às 06:00 (expediente): o que sai à 01h é da noite anterior;
//   • o espeto que vai dentro do lanche conta também na linha do espeto
//     ("emLanche"), porque o estoque baixa o espeto;
//   • no período que inclui agora, o que já foi para a cozinha em mesa ainda
//     aberta aparece em "aberto" (o estoque já baixou; a conta não fechou).
app.get("/relatorio/itens", authMiddleware(["dono"]), async (req, res) => {
  const per = periodoDaConsulta(req.query, { expediente: true });
  if (!per) return res.status(400).json({ erro: "Informe dia=AAAA-MM-DD, semana=AAAA-MM-DD, mes=AAAA-MM, ano=AAAA ou de/ate" });
  const noPeriodo = { $gte: per.inicio, $lt: per.fim };
  const agora = new Date();
  const incluiAgora = per.inicio <= agora && agora < per.fim;
  try {
    const [vendas, pedidos, equipe, perdas, estoques, mesas] = await Promise.all([
      VendaSalaoDB.find({ fechamento: noPeriodo }).select("itens fechamento").lean(),
      PedidoDB.find({ status: "entregue", $or: [{ entregueEm: noPeriodo }, { entregueEm: null, horario: noPeriodo }] }).select("itens entregueEm horario").lean(),
      ConsumoInternoDB.find({ data: noPeriodo }).select("itens data").lean(),
      MovEstoqueDB.find({ tipo: "perda", horario: noPeriodo }).lean(),
      EstoqueDB.find({}).select("nome cardapioNomes categoria unidade tipo consumoPorVenda").lean(),
      incluiAgora ? MesaSalaoDB.find({ dataStr: diaOperacional() }).select("mesaId dados").lean() : [],
    ]);
    const itens = {}, porPeriodo = {};
    const categoriaDo = (nome, it) => CARDAPIO.find(c => String(c.nome).toLowerCase() === nome.toLowerCase())?.categoria || it?.categoria || it?.cat || "Outros";
    const linha = (nome, extra = {}) => {
      const k = nome.toLowerCase() + "|" + (extra.unidade || "un");
      return (itens[k] ||= { chave: k, nome, categoria: extra.categoria || categoriaDo(nome, extra), unidade: extra.unidade || "un", salao: 0, salaoValor: 0, delivery: 0, deliveryValor: 0, cortesia: 0, equipe: 0, perdas: 0, emLanche: 0, aberto: 0, porPeriodo: {} });
    };
    // geral=false: entra na linha do item, mas não no gráfico do período
    // inteiro (o espeto do lanche já está contado no lanche; a mesa aberta
    // ainda não é venda)
    const somar = (l, campo, q, quando, valor = 0, geral = true) => {
      l[campo] += q;
      if (valor) l[campo + "Valor"] += valor;
      const p = per.chave(quando);
      l.porPeriodo[p] = (l.porPeriodo[p] || 0) + q;
      if (!geral) return;
      const pp = (porPeriodo[p] ||= { periodo: p, quantidade: 0, valor: 0 });
      if (l.unidade === "un") pp.quantidade += q;
      pp.valor += valor;
    };
    const nomeDe = (it) => String(it?.nomeBase || it?.nome || "").trim();
    // Espetos de dentro do lanche (mesma regra da baixa do estoque, estoque/baixa.js)
    const espetosDe = (it) => (Array.isArray(it?.espetos) && it.espetos.length ? it.espetos : (it?.espeto ? [it.espeto] : [])).map(e => String(e || "").trim()).filter(Boolean);
    // O espeto de dentro do lanche entra sempre como "emLanche" (vendido, da
    // equipe ou em mesa aberta): assim os totais de cada coluna não contam o
    // mesmo lanche duas vezes, e o total da linha do espeto bate com o estoque.
    const contar = (it, campo, quando, { comValor = false, geral = true } = {}) => {
      const n = nomeDe(it); if (!n) return;
      const q = Number(it.qty) || 1;
      somar(linha(n, it), campo, q, quando, comValor ? q * (Number(it.preco) || 0) : 0, geral);
      for (const e of espetosDe(it)) somar(linha(e), "emLanche", q, quando, 0, false);
    };
    // Cortesia: saiu do estoque, mas não foi vendida. A parte cobrada fica em
    // "salão" (com valor); a dada pela casa vai para "cortesia" (sem valor e
    // fora do gráfico do período, que é de venda).
    for (const v of vendas) for (const it of v.itens || []) {
      const q = Number(it.qty) || 1;
      const c = Math.min(q, Math.max(0, Math.floor(Number(it.cortesia) || 0)));
      if (q - c > 0) contar(c ? { ...it, qty: q - c } : it, "salao", v.fechamento, { comValor: true });
      if (c > 0) contar({ ...it, qty: c }, "cortesia", v.fechamento, { geral: false });
    }
    for (const pd of pedidos) for (const it of pd.itens || []) contar(it, "delivery", pd.entregueEm || pd.horario, { comValor: true });
    for (const c of equipe) for (const it of c.itens || []) contar(it, "equipe", c.data);
    // Mesas abertas agora: só as rodadas (o que foi para a cozinha ou lançado
    // na conta), que é o que o estoque já baixou. Rodada paga já saiu da mesa.
    for (const m of mesas) for (const sc of m.dados?.subComandas || []) for (const r of sc.rodadas || []) {
      if (!r?.id) continue;   // rodada sem id (painel antigo) só baixa no fechamento
      const quando = r.hora ? new Date(r.hora) : agora;
      if (quando < per.inicio || quando >= per.fim) continue;
      for (const it of r.itens || []) contar(it, "aberto", quando, { geral: false });
    }
    for (const m of perdas) {
      const est = estoques.find(e => String(e._id) === String(m.estoqueId));
      const unidade = est?.tipo === "chopp" ? "L" : (est?.unidade || "un");
      const porUnidade = unidade === "un" && (Number(est?.consumoPorVenda) || 1) === 1 && est?.cardapioNomes?.[0];
      const l = porUnidade ? linha(est.cardapioNomes[0]) : linha(est?.nome || m.estoqueNome || "?", { unidade, categoria: est?.categoria || "Estoque" });
      somar(l, "perdas", Number(m.quantidade) || 0, m.horario);
    }
    const r4 = (v) => Math.round((Number(v) || 0) * 10000) / 10000;
    // Hora a hora do expediente: 06h primeiro, a madrugada no fim
    const ordenar = (a, b) => (per.ordem ? per.ordem(a.periodo) - per.ordem(b.periodo) : a.periodo.localeCompare(b.periodo));
    const lista = Object.values(itens).map(l => ({
      ...l, salaoValor: arred(l.salaoValor), deliveryValor: arred(l.deliveryValor), perdas: r4(l.perdas),
      vendido: l.salao + l.delivery, vendidoValor: arred(l.salaoValor + l.deliveryValor),
      // Total = tudo que saiu do estoque por causa desse item no período
      total: r4(l.salao + l.delivery + l.cortesia + l.equipe + l.perdas + l.emLanche + l.aberto),
      porPeriodo: Object.entries(l.porPeriodo).map(([periodo, quantidade]) => ({ periodo, quantidade: r4(quantidade) })).sort(ordenar),
    })).sort((a, b) => b.total - a.total || a.nome.localeCompare(b.nome, "pt-BR"));
    const un = lista.filter(l => l.unidade === "un");
    res.json({
      inicio: per.inicio, fim: per.fim, agrupar: per.agrupar, expediente: true,
      totais: {
        vendido: un.reduce((t, l) => t + l.vendido, 0), vendidoValor: arred(lista.reduce((t, l) => t + l.vendidoValor, 0)),
        salao: un.reduce((t, l) => t + l.salao, 0), delivery: un.reduce((t, l) => t + l.delivery, 0),
        equipe: un.reduce((t, l) => t + l.equipe, 0), perdas: r4(un.reduce((t, l) => t + l.perdas, 0)),
        emLanche: un.reduce((t, l) => t + l.emLanche, 0), aberto: un.reduce((t, l) => t + l.aberto, 0),
        cortesia: un.reduce((t, l) => t + l.cortesia, 0),
        vendas: vendas.length, pedidos: pedidos.length,
      },
      porPeriodo: Object.values(porPeriodo).map(p => ({ ...p, valor: arred(p.valor) })).sort(ordenar),
      itens: lista,
    });
  } catch (e) {
    console.error("Erro no relatório por item:", e.message);
    res.status(500).json({ erro: "Erro ao montar o relatório por item" });
  }
});

// GET /estoque/perdas — perdas da semana, do mês ou do ano (ou de/ate),
// por item, por motivo e período a período.
//   ?semana=AAAA-MM-DD (qualquer dia da semana; vai de segunda a domingo)
//   ?mes=AAAA-MM   ?ano=AAAA   ?de=ISO&ate=ISO
app.get("/estoque/perdas", authMiddleware(["dono"]), async (req, res) => {
  const per = periodoDaConsulta(req.query);
  if (!per) return res.status(400).json({ erro: "Informe semana=AAAA-MM-DD, mes=AAAA-MM, ano=AAAA ou de/ate" });
  try {
    const lista = await MovEstoqueDB.find({ tipo: "perda", horario: { $gte: per.inicio, $lt: per.fim } }).sort({ horario: -1 }).lean();
    const estoques = await EstoqueDB.find({ _id: { $in: [...new Set(lista.map(m => String(m.estoqueId)))] } }).select("unidade tipo").lean();
    const unidadeDe = Object.fromEntries(estoques.map(e => [String(e._id), e.tipo === "chopp" ? "L" : (e.unidade || "un")]));
    const porItem = {}, porMotivo = {}, porPeriodo = {};
    let custoTotal = 0, semCusto = 0;
    for (const m of lista) {
      const custo = arred((m.quantidade || 0) * (m.custoUnitario || 0));
      custoTotal += custo;
      if (!m.custoUnitario) semCusto++;
      const k = String(m.estoqueId);
      if (!porItem[k]) porItem[k] = { estoqueId: k, nome: m.estoqueNome, unidade: unidadeDe[k] || "un", quantidade: 0, custo: 0, vezes: 0 };
      porItem[k].quantidade += m.quantidade || 0; porItem[k].custo += custo; porItem[k].vezes++;
      if (!porMotivo[m.motivo]) porMotivo[m.motivo] = { motivo: m.motivo, vezes: 0, custo: 0 };
      porMotivo[m.motivo].vezes++; porMotivo[m.motivo].custo += custo;
      const p = per.chave(m.horario);
      if (!porPeriodo[p]) porPeriodo[p] = { periodo: p, lancamentos: 0, custo: 0 };
      porPeriodo[p].lancamentos++; porPeriodo[p].custo += custo;
    }
    res.json({
      mes: req.query.mes, agrupar: per.agrupar, inicio: per.inicio, fim: per.fim,
      custoTotal: arred(custoTotal), lancamentos: lista.length, semCusto,
      porItem: Object.values(porItem).map(i => ({ ...i, custo: arred(i.custo) })).sort((a, b) => b.custo - a.custo || b.quantidade - a.quantidade),
      porMotivo: Object.values(porMotivo).map(m => ({ ...m, custo: arred(m.custo) })).sort((a, b) => b.vezes - a.vezes),
      porPeriodo: Object.values(porPeriodo).map(p => ({ ...p, custo: arred(p.custo) })).sort((a, b) => a.periodo.localeCompare(b.periodo)),
      lista: lista.map(m => ({ _id: m._id, estoqueId: m.estoqueId, nome: m.estoqueNome, unidade: unidadeDe[String(m.estoqueId)] || "un", quantidade: m.quantidade, motivo: m.motivo, descricao: m.descricao || "", horario: m.horario, custo: arred((m.quantidade || 0) * (m.custoUnitario || 0)) })),
    });
  } catch (e) {
    console.error("Erro ao listar perdas:", e.message);
    res.status(500).json({ erro: "Erro ao listar as perdas" });
  }
});

// Ajuste manual (inventário)
app.post("/estoque/:id/ajuste", authMiddleware(["dono"]), async (req, res) => {
  const { motivo } = req.body;
  if (req.body.quantidade === undefined) return res.status(400).json({ erro: "quantidade obrigatória" });
  const quantidade = lerQtd(req.body.quantidade);
  if (!Number.isFinite(quantidade) || quantidade < 0 || quantidade > 1e7) return res.status(400).json({ erro: "quantidade inválida" });
  try {
    const est = await EstoqueDB.findById(req.params.id);
    if (!est) return res.status(404).json({ erro: "Item não encontrado" });
    const diff = quantidade - (Number.isFinite(est.quantidade) ? est.quantidade : 0);
    await EstoqueDB.findByIdAndUpdate(est._id, {
      quantidade,
      alertaEnviado: quantidade > est.minimo ? false : est.alertaEnviado,
    });
    await MovEstoqueDB.create({
      estoqueId: est._id, estoqueNome: est.nome,
      tipo: "ajuste", quantidade: diff,
      motivo: motivo || "ajuste manual",
    });
    res.json({ quantidade });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// Movimentações / histórico
app.get("/estoque/:id/movimentacoes", authMiddleware(["dono"]), async (req, res) => {
  try {
    const lista = await MovEstoqueDB.find({ estoqueId: req.params.id })
      .sort({ horario: -1 }).limit(100).lean();
    res.json(lista);
  } catch { res.json([]); }
});

// ── LUCRO API ─────────────────────────────────────────────────
// ── GASTOS DA LOJA E RELATÓRIO DO MÊS ─────────────────────────
// O mês é o de Brasília (UTC-3, sem horário de verão), não o do servidor:
// uma venda fechada às 23h30 do dia 31 é do mês que acabou.
const FUSO_MS = 3 * 60 * 60 * 1000;
function limitesDoMes(mes) {
  const m = String(mes || "").match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const ano = Number(m[1]), mesN = Number(m[2]);
  if (mesN < 1 || mesN > 12) return null;
  return {
    inicio: new Date(Date.UTC(ano, mesN - 1, 1) + FUSO_MS),
    fim: new Date(Date.UTC(ano, mesN, 1) + FUSO_MS),
  };
}
const diaBrasilia = (d) => new Date(new Date(d).getTime() - FUSO_MS).toISOString().slice(0, 10);
const arred = (v) => Math.round((Number(v) || 0) * 100) / 100;

// Período pedido por um relatório, sempre no horário de Brasília:
//   semana=AAAA-MM-DD (segunda a domingo da semana desse dia) | mes=AAAA-MM |
//   ano=AAAA | de=ISO&ate=ISO. Devolve o intervalo e como agrupar (dia ou mês).
// expediente: true -> os dias vão das 06:00 às 06:00 de Brasília (como o
// salão), e o que sai depois da meia-noite conta no dia anterior. Só o
// relatório de itens usa (18/11/2026); os outros seguem com o dia civil.
// Período com hora exata (de/ate ISO) não muda.
function periodoDaConsulta(q = {}, { expediente = false } = {}) {
  const SEIS = expediente ? 6 * 3600 * 1000 : 0;
  const FUSO = FUSO_MS + SEIS;   // início do dia em UTC
  const porDia = (d) => diaBrasilia(new Date(d).getTime() - SEIS);
  const porMes = (d) => porDia(d).slice(0, 7);
  if (q.ano !== undefined) {
    const a = Number(q.ano);
    if (!Number.isInteger(a) || a < 2000 || a > 2100) return null;
    return { inicio: new Date(Date.UTC(a, 0, 1) + FUSO), fim: new Date(Date.UTC(a + 1, 0, 1) + FUSO), agrupar: "mes", chave: porMes };
  }
  if (q.dia !== undefined) {
    const m = String(q.dia).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const d0 = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (isNaN(d0)) return null;
    const porHora = (d) => new Date(new Date(d).getTime() - FUSO_MS).toISOString().slice(11, 13) + "h";
    // No expediente a hora 00h vem depois das 23h
    const ordem = SEIS ? (p) => (parseInt(p, 10) - 6 + 24) % 24 : undefined;
    return { inicio: new Date(d0 + FUSO), fim: new Date(d0 + 86400000 + FUSO), agrupar: "hora", chave: porHora, ordem };
  }
  if (q.mes !== undefined) {
    const lim = limitesDoMes(q.mes);
    return lim ? { inicio: new Date(lim.inicio.getTime() + SEIS), fim: new Date(lim.fim.getTime() + SEIS), agrupar: "dia", chave: porDia } : null;
  }
  if (q.semana !== undefined) {
    const m = String(q.semana).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const dia = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    if (isNaN(dia)) return null;
    const desdeSegunda = (dia.getUTCDay() + 6) % 7;   // segunda = 0
    const seg = Date.UTC(dia.getUTCFullYear(), dia.getUTCMonth(), dia.getUTCDate() - desdeSegunda);
    return { inicio: new Date(seg + FUSO), fim: new Date(seg + 7 * 86400000 + FUSO), agrupar: "dia", chave: porDia };
  }
  if (q.de !== undefined || q.ate !== undefined) {
    // Só a data (de=2026-10-01&ate=2026-10-15): dias inteiros em Brasília, os
    // dois inclusos (relatório entre datas, 04/11/2026). Mais de 3 meses
    // agrupa por mês. Com hora (ISO completo) vale o instante exato.
    const soDia = (s) => { const m = String(s ?? "").match(/^(\d{4})-(\d{2})-(\d{2})$/); if (!m) return null; const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])); return new Date(t).toISOString().slice(0, 10) === m[0] ? t : null; };
    if (soDia(q.de) !== null || soDia(q.ate) !== null) {
      const a = soDia(q.de), b = soDia(q.ate);
      if (a === null || b === null || b < a || b - a > 3 * 366 * 86400000) return null;
      const longo = b - a >= 92 * 86400000;
      return { inicio: new Date(a + FUSO), fim: new Date(b + 86400000 + FUSO), agrupar: longo ? "mes" : "dia", chave: longo ? porMes : porDia };
    }
    const de = new Date(q.de), ate = q.ate ? new Date(q.ate) : new Date();
    if (isNaN(de) || isNaN(ate) || ate < de) return null;
    return { inicio: de, fim: ate, agrupar: "dia", chave: porDia };
  }
  return null;
}

function validarDespesa(b, parcial = false) {
  const out = {};
  if (b.data !== undefined || !parcial) {
    const d = new Date(b.data);
    if (isNaN(d)) return { erro: "Data inválida" };
    out.data = d;
  }
  if (b.tipo !== undefined || !parcial) {
    const t = String(b.tipo || "").trim();
    if (!t) return { erro: "Informe o tipo do gasto" };
    out.tipo = t.slice(0, 40);
  }
  if (b.valor !== undefined || !parcial) {
    const v = typeof b.valor === "string" ? parseFloat(b.valor.replace(/\./g, "").replace(",", ".")) : Number(b.valor);
    if (!Number.isFinite(v) || v <= 0) return { erro: "Valor deve ser maior que zero" };
    if (v > 1000000) return { erro: "Valor alto demais; confira" };
    out.valor = arred(v);
  }
  if (b.descricao !== undefined) out.descricao = String(b.descricao || "").trim().slice(0, 200);
  if (b.forma !== undefined) out.forma = ["dinheiro", "pix", "cartao", "boleto", "outro"].includes(b.forma) ? b.forma : "";
  if (b.doCaixa !== undefined) out.doCaixa = b.doCaixa === true || b.doCaixa === "true";
  return { dados: out };
}

// GET /despesas?mes=YYYY-MM
app.get("/despesas", authMiddleware(["dono"]), async (req, res) => {
  const lim = limitesDoMes(req.query.mes);
  if (!lim) return res.status(400).json({ erro: "Informe mes=AAAA-MM" });
  try {
    const lista = await DespesaDB.find({ data: { $gte: lim.inicio, $lt: lim.fim } }).sort({ data: -1, createdAt: -1 }).lean();
    res.json(lista);
  } catch (e) {
    console.error("Erro ao listar despesas:", e.message);
    res.status(500).json({ erro: "Erro ao listar gastos" });
  }
});

app.post("/despesas", authMiddleware(["dono"]), async (req, res) => {
  const v = validarDespesa(req.body || {});
  if (v.erro) return res.status(400).json({ erro: v.erro });
  try {
    const d = await DespesaDB.create({ ...v.dados, criadoPor: req.user?.nome || req.user?.role || "" });
    res.status(201).json(d);
  } catch (e) {
    console.error("Erro ao lançar despesa:", e.message);
    res.status(500).json({ erro: "Erro ao salvar o gasto" });
  }
});

app.put("/despesas/:id", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Id inválido" });
  const v = validarDespesa(req.body || {}, true);
  if (v.erro) return res.status(400).json({ erro: v.erro });
  try {
    const d = await DespesaDB.findByIdAndUpdate(req.params.id, { $set: v.dados }, { new: true }).lean();
    if (!d) return res.status(404).json({ erro: "Gasto não encontrado" });
    res.json(d);
  } catch (e) {
    console.error("Erro ao alterar despesa:", e.message);
    res.status(500).json({ erro: "Erro ao alterar o gasto" });
  }
});

app.delete("/despesas/:id", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Id inválido" });
  try {
    const d = await DespesaDB.findByIdAndDelete(req.params.id).lean();
    if (!d) return res.status(404).json({ erro: "Gasto não encontrado" });
    res.json({ ok: true });
  } catch (e) {
    console.error("Erro ao excluir despesa:", e.message);
    res.status(500).json({ erro: "Erro ao excluir o gasto" });
  }
});

// ── CONSUMO DA EQUIPE: regra, configuração e relatório ───────
// Lista de donos e desconto por espeto (Rel. → Equipe). Guardado na config.
async function configEquipe() {
  try {
    const doc = await ConfigDB.findOne({ chave: "equipe" }).lean();
    if (doc?.valor) return { ...EQUIPE_PADRAO, ...doc.valor };
  } catch (e) { console.error("Erro ao ler config da equipe:", e.message); }
  return { ...EQUIPE_PADRAO };
}
app.get("/config/equipe", authMiddleware(["dono"]), async (req, res) => res.json(await configEquipe()));
app.put("/config/equipe", authMiddleware(["dono"]), async (req, res) => {
  const atual = await configEquipe();
  const novo = { ...atual };
  if (Array.isArray(req.body?.donos)) {
    const nomes = [...new Set(req.body.donos.map(n => String(n || "").trim()).filter(Boolean))].slice(0, 20);
    if (!nomes.length) return res.status(400).json({ erro: "Informe ao menos um dono" });
    novo.donos = nomes.map(n => n.slice(0, 40));
  }
  if (req.body?.descontoEspeto !== undefined) {
    const d = Number(String(req.body.descontoEspeto).replace(",", "."));
    if (!Number.isFinite(d) || d < 0 || d > 100) return res.status(400).json({ erro: "Desconto inválido" });
    novo.descontoEspeto = arred(d);
  }
  try {
    await ConfigDB.updateOne({ chave: "equipe" }, { valor: novo }, { upsert: true });
    res.json(novo);
  } catch (e) { res.status(500).json({ erro: "Erro ao salvar" }); }
});

// Registros de antes da regra (sem tipo/valorRegra) são calculados agora
async function completarRegistrosEquipe(lista) {
  if (!lista.some(c => !c.tipo || c.valorRegra === null || c.valorRegra === undefined)) return lista;
  const [config, estoques] = await Promise.all([configEquipe(), EstoqueDB.find({ ativo: true }).lean()]);
  return lista.map(c => (c.tipo && c.valorRegra !== null && c.valorRegra !== undefined)
    ? c : { ...c, ...calcularConsumo({ pessoa: c.pessoa, itens: c.itens, cardapio: CARDAPIO, estoques, config }) });
}

// Relatório por nome: o que cada um consumiu e quanto deve (dono = custo,
// funcionário = regra ou valor corrigido)
async function relatorioEquipe(listaBruta) {
  const lista = await completarRegistrosEquipe(listaBruta);
  // Auditoria: o custo do dono fica gravado com o custo do dia. Se o estoque
  // tinha um custo errado (5,68 gravado como 568) ou faltando, o relatório
  // mostra quanto daria hoje e quais itens ainda estão sem custo.
  const [config, estoques] = await Promise.all([configEquipe(), EstoqueDB.find({ ativo: true }).lean()]);
  const hojeDe = new Map(lista.filter(c => c.tipo === "dono").map(c => [String(c._id), calcularConsumo({ pessoa: c.pessoa, itens: c.itens, cardapio: CARDAPIO, estoques, config })]));
  const porPessoa = {};
  for (const c of lista) {
    const nome = (c.pessoa || "").trim() || "Sem nome";
    const k = nome.toLowerCase();
    if (!porPessoa[k]) porPessoa[k] = { pessoa: nome, tipo: c.tipo, vezes: 0, itens: 0, total: 0, pago: 0, emAberto: 0, custo: 0, editados: 0, semCusto: 0, produtos: {} };
    const pp = porPessoa[k];
    pp.vezes++; pp.total += valorEfetivo(c); pp.custo += Number(c.custo) || 0; pp.semCusto += Number(c.semCusto) || 0;
    if (c.pagoEm) pp.pago += valorEfetivo(c); else pp.emAberto += valorEfetivo(c);
    if (c.tipo === "funcionario" && c.valor !== null && c.valor !== undefined) pp.editados++;
    if (c.tipo === "dono") pp.tipo = "dono";
    for (const it of c.itens || []) {
      const q = Number(it.qty) || 1;
      pp.itens += q;
      pp.produtos[it.nome] = (pp.produtos[it.nome] || 0) + q;
    }
  }
  const pessoas = Object.values(porPessoa)
    .map(pp => ({ ...pp, total: arred(pp.total), pago: arred(pp.pago), emAberto: arred(pp.emAberto), custo: arred(pp.custo), produtos: Object.entries(pp.produtos).map(([nome, qtd]) => ({ nome, qtd })).sort((a, b) => b.qtd - a.qtd) }))
    .sort((a, b) => (a.tipo === b.tipo ? b.total - a.total : a.tipo === "dono" ? -1 : 1));
  const soma = (tipo, campo = "total") => arred(pessoas.filter(p => p.tipo === tipo).reduce((s, p) => s + p[campo], 0));
  return {
    lancamentos: lista.length,
    emAberto: arred(pessoas.reduce((s, p) => s + p.emAberto, 0)),
    pagoTotal: arred(pessoas.reduce((s, p) => s + p.pago, 0)),
    itensTotal: pessoas.reduce((s, p) => s + p.itens, 0),
    donos: { total: soma("dono"), emAberto: soma("dono", "emAberto"), pago: soma("dono", "pago"), pessoas: pessoas.filter(p => p.tipo === "dono").length },
    funcionarios: { total: soma("funcionario"), emAberto: soma("funcionario", "emAberto"), pago: soma("funcionario", "pago"), pessoas: pessoas.filter(p => p.tipo === "funcionario").length },
    semCusto: [...hojeDe.values()].filter(h => h.semCusto > 0).length,
    itensSemCusto: [...new Set([...hojeDe.values()].flatMap(h => h.semCustoItens))].sort((a, b) => a.localeCompare(b, "pt-BR")),
    divergentes: lista.filter(c => c.tipo === "dono" && !c.pagoEm && Math.abs((hojeDe.get(String(c._id))?.custo ?? c.custo) - (Number(c.custo) || 0)) >= 0.01).map(c => String(c._id)),
    porPessoa: pessoas,
    lista: lista.map(c => {
      const hoje = hojeDe.get(String(c._id));
      return {
        _id: c._id, pessoa: c.pessoa, tipo: c.tipo, subComanda: c.subComanda, data: c.data,
        custo: arred(c.custo), semCusto: c.semCusto || 0, valorRegra: arred(c.valorRegra), valor: c.valor ?? null, valorEfetivo: valorEfetivo(c),
        custoHoje: hoje ? hoje.custo : null, semCustoItens: hoje ? hoje.semCustoItens : [], custoSuspeito: hoje ? hoje.custoSuspeito : 0,
        custoOriginal: c.custoOriginal ?? null, recalculadoEm: c.recalculadoEm || null,
        itens: (c.itens || []).map(it => ({ nome: it.nome, qty: Number(it.qty) || 1, nota: String(it.nota || "").trim() })),
        observacao: c.observacao || "",
        pagoEm: c.pagoEm || null, formaPagamento: c.formaPagamento || "", pagoPor: c.pagoPor || "",
      };
    }),
  };
}

// ── CONSUMO DA EQUIPE: lançar, listar e desfazer ─────────────
// POST /consumo-interno { mesa, subComanda, pessoa, itens, liberarMesa }
// Baixa o estoque (motivo "consumo da equipe") e tira os itens da mesa, como
// um fechamento — mas sem venda, sem pagamento e sem entrar no caixa.
app.post("/consumo-interno", authMiddleware(["dono"]), async (req, res) => {
  const itens = Array.isArray(req.body.itens) ? req.body.itens : [];
  if (!itens.length) return res.status(400).json({ erro: "Nenhum item para registrar" });
  for (const it of itens) {
    const q = Number(it?.qty ?? 1);
    if (!it || typeof it.nome !== "string" || !it.nome.trim() || !Number.isFinite(q) || q <= 0) return res.status(400).json({ erro: "Item inválido na lista" });
  }
  const mesa = Number(req.body.mesa) || 901;
  const lib = req.body.liberarMesa;
  let liberar = null;
  if (lib && typeof lib === "object") {
    if (Number(lib.mesaId) !== mesa) return res.status(400).json({ erro: "Mesa não confere" });
    if (!["mesa", "comanda"].includes(lib.modo)) return res.status(400).json({ erro: "Modo inválido" });
    const scIds = Array.isArray(lib.scIds) ? lib.scIds.map(Number).filter(Number.isFinite) : [];
    if (lib.modo === "comanda" && !scIds.length) return res.status(400).json({ erro: "Informe a comanda" });
    liberar = { mesaId: mesa, modo: lib.modo, scIds };
  }
  const quem = req.user?.nome || req.user?.role || "";
  try {
    const valorCardapio = arred(itens.reduce((s, it) => s + (Number(it.qty) || 1) * (Number(it.preco) || 0), 0));
    const pessoa = String(req.body.pessoa || "").trim().slice(0, 60);
    const [config, estoques] = await Promise.all([configEquipe(), EstoqueDB.find({ ativo: true }).lean()]);
    const regra = calcularConsumo({ pessoa, itens, cardapio: CARDAPIO, estoques, config });
    const reg = await ConsumoInternoDB.create({
      mesa, subComanda: String(req.body.subComanda || "").slice(0, 40),
      pessoa, itens, ...regra, valor: null, valorCardapio, criadoPor: quem,
      observacao: String(req.body.observacao || "").trim().slice(0, 300),
    });
    const resposta = reg.toObject();
    let antes = null;
    if (liberar) {
      try {
        const m = await liberarMesaAposVenda(liberar, itens, quem);
        if (m) { resposta.mesaAtualizada = { versao: m.versao, dados: m.dados }; antes = m.antes; }
      } catch (e) {
        console.error("Consumo gravado, mas a mesa não foi liberada:", e.message);
        resposta.mesaErro = e.message;
        antes = (await MesaSalaoDB.findOne({ dataStr: diaOperacional(), mesaId: liberar.mesaId }).lean().catch(() => null))?.dados || null;
      }
    }
    await baixarNoFechamento(itens, antes, liberar, "interno:" + reg._id, "consumo da equipe", rodadasPagasDo(req.body, liberar));
    res.status(201).json(resposta);
  } catch (e) {
    console.error("Erro ao registrar consumo da equipe:", e.message);
    res.status(500).json({ erro: "Erro ao registrar o consumo" });
  }
});

// GET /consumo-interno?semana=|mes=|ano=|de=&ate= — por pessoa e por item
app.get("/consumo-interno", authMiddleware(["dono"]), async (req, res) => {
  const per = periodoDaConsulta(req.query);
  if (!per) return res.status(400).json({ erro: "Informe semana, mes, ano ou de/ate" });
  try {
    const lista = await ConsumoInternoDB.find({ data: { $gte: per.inicio, $lt: per.fim } }).sort({ data: -1 }).lean();
    res.json(await relatorioEquipe(lista));
  } catch (e) {
    console.error("Erro ao listar consumo da equipe:", e.message);
    res.status(500).json({ erro: "Erro ao listar o consumo da equipe" });
  }
});

// PATCH /consumo-interno/:id { valor } — quanto cobrar da pessoa por este
// lançamento. Vazio/null volta a "sem valor".
// POST /consumo-interno/recalcular { ids } — refaz o custo dos lançamentos de
// DONO com o custo cadastrado hoje no estoque. Serve para quando o custo
// estava errado ou faltando no dia. O valor de antes fica em custoOriginal.
// Funcionário não muda (o valor dele é cardápio − desconto, ou o corrigido).
app.post("/consumo-interno/recalcular", authMiddleware(["dono"]), async (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(String).filter(id => mongoose.Types.ObjectId.isValid(id));
  if (!ids.length) return res.status(400).json({ erro: "Nenhum lançamento informado" });
  if (ids.length > 500) return res.status(400).json({ erro: "Lançamentos demais de uma vez" });
  try {
    const [config, estoques, regs] = await Promise.all([configEquipe(), EstoqueDB.find({ ativo: true }).lean(), ConsumoInternoDB.find({ _id: { $in: ids } }).lean()]);
    const alterados = [];
    for (const c of regs) {
      const hoje = calcularConsumo({ pessoa: c.pessoa, itens: c.itens, cardapio: CARDAPIO, estoques, config });
      const tipo = c.tipo || hoje.tipo;
      if (tipo !== "dono" || c.pagoEm) continue;   // pago fica como foi pago
      const de = Number(c.custo) || 0;
      if (c.tipo && Math.abs(hoje.custo - de) < 0.01 && hoje.semCusto === (c.semCusto || 0)) continue;
      await ConsumoInternoDB.updateOne({ _id: c._id }, {
        tipo, custo: hoje.custo, valorRegra: hoje.custo, semCusto: hoje.semCusto, semCustoItens: hoje.semCustoItens, custoSuspeito: hoje.custoSuspeito,
        custoOriginal: c.custoOriginal ?? (c.tipo ? de : null), recalculadoEm: new Date(),
      });
      alterados.push({ _id: c._id, pessoa: c.pessoa, de: c.tipo ? de : null, para: hoje.custo });
    }
    console.log(`Consumo da equipe: ${alterados.length} lançamento(s) de dono recalculado(s) por ${req.user?.nome || req.user?.role}: ${alterados.map(a => `${a.pessoa} ${a.de} -> ${a.para}`).join("; ")}`);
    res.json({ ok: true, alterados });
  } catch (e) {
    console.error("Erro ao recalcular consumo da equipe:", e.message);
    res.status(500).json({ erro: "Erro ao recalcular" });
  }
});

// POST /consumo-interno/baixa { ids, pago = true, forma } — dá (ou desfaz) a
// baixa de pagamento de um ou vários lançamentos ("dar baixa em tudo" da
// pessoa no período). O lançamento não some: só fica marcado como pago.
const FORMAS_BAIXA = ["dinheiro", "pix", "cartao", "desconto no salario", "outro"];
app.post("/consumo-interno/baixa", authMiddleware(["dono"]), async (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(String).filter(id => mongoose.Types.ObjectId.isValid(id));
  if (!ids.length) return res.status(400).json({ erro: "Nenhum lançamento informado" });
  if (ids.length > 500) return res.status(400).json({ erro: "Lançamentos demais de uma vez" });
  const pagar = req.body?.pago !== false;
  const forma = String(req.body?.forma || "").trim().toLowerCase();
  if (pagar && !FORMAS_BAIXA.includes(forma)) return res.status(400).json({ erro: "Escolha a forma: dinheiro, pix, cartão, desconto no salário ou outro" });
  const quem = req.user?.nome || req.user?.role || "";
  try {
    // "pagoEm: null" também pega lançamento antigo, gravado antes deste campo
    const r = pagar
      ? await ConsumoInternoDB.updateMany({ _id: { $in: ids }, pagoEm: null }, { $set: { pagoEm: new Date(), formaPagamento: forma, pagoPor: quem } })
      : await ConsumoInternoDB.updateMany({ _id: { $in: ids }, pagoEm: { $ne: null } }, { $set: { pagoEm: null, formaPagamento: "", pagoPor: "" } });
    console.log(`Consumo da equipe: ${pagar ? "baixa" : "baixa desfeita"} em ${r.modifiedCount} lançamento(s) por ${quem}${pagar ? " (" + forma + ")" : ""}`);
    res.json({ ok: true, alterados: r.modifiedCount });
  } catch (e) {
    console.error("Erro na baixa do consumo da equipe:", e.message);
    res.status(500).json({ erro: "Erro ao dar baixa" });
  }
});

// PATCH /consumo-interno/:id/observacao { observacao } — anotação livre em
// qualquer lançamento (dono ou funcionário), inclusive nos antigos, gravados
// antes de existir observação (pedido da dona, 21/10/2026). Vazio apaga.
app.patch("/consumo-interno/:id/observacao", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Id inválido" });
  if (typeof req.body?.observacao !== "string") return res.status(400).json({ erro: "Informe a observação" });
  const observacao = req.body.observacao.trim().slice(0, 300);
  try {
    const c = await ConsumoInternoDB.findByIdAndUpdate(req.params.id, { $set: { observacao } }, { new: true }).lean();
    if (!c) return res.status(404).json({ erro: "Lançamento não encontrado" });
    res.json({ ok: true, observacao: c.observacao || "" });
  } catch (e) {
    console.error("Erro ao salvar observação do consumo:", e.message);
    res.status(500).json({ erro: "Erro ao salvar a observação" });
  }
});

app.patch("/consumo-interno/:id", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Id inválido" });
  const v = req.body?.valor;
  let valor = null;
  if (v !== null && v !== undefined && v !== "") {
    valor = typeof v === "string" ? parseFloat(v.replace(/[R$\s]/g, "").replace(/\./g, "").replace(",", ".")) : Number(v);
    if (!Number.isFinite(valor) || valor < 0 || valor > 100000) return res.status(400).json({ erro: "Valor inválido" });
    valor = arred(valor);
  }
  try {
    const atual = await ConsumoInternoDB.findById(req.params.id).lean();
    if (!atual) return res.status(404).json({ erro: "Lançamento não encontrado" });
    const [reg] = await completarRegistrosEquipe([atual]);
    if (reg.tipo === "dono") return res.status(400).json({ erro: "Dono paga o preço de custo; esse valor não se edita" });
    if (atual.pagoEm) return res.status(409).json({ erro: "Esse consumo já está pago. Desfaça a baixa para mudar o valor." });
    const c = await ConsumoInternoDB.findByIdAndUpdate(req.params.id, { $set: { valor } }, { new: true }).lean();
    res.json({ ok: true, valor: c.valor, valorEfetivo: valorEfetivo({ ...reg, valor: c.valor }) });
  } catch (e) {
    console.error("Erro ao definir valor do consumo:", e.message);
    res.status(500).json({ erro: "Erro ao salvar o valor" });
  }
});

// DELETE /consumo-interno/:id — lançamento errado: devolve o estoque
app.delete("/consumo-interno/:id", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Id inválido" });
  try {
    const atual = await ConsumoInternoDB.findById(req.params.id).select("pagoEm").lean();
    if (!atual) return res.status(404).json({ erro: "Lançamento não encontrado" });
    if (atual.pagoEm) return res.status(409).json({ erro: "Esse consumo já está pago. Desfaça a baixa antes de desfazer o consumo." });
    const c = await ConsumoInternoDB.findByIdAndDelete(req.params.id).lean();
    if (!c) return res.status(404).json({ erro: "Lançamento não encontrado" });
    const devolvido = await estornarEstoqueDaVenda("interno:" + req.params.id);
    res.json({ ok: true, estoqueDevolvido: devolvido });
  } catch (e) {
    console.error("Erro ao desfazer consumo da equipe:", e.message);
    res.status(500).json({ erro: "Erro ao desfazer" });
  }
});

// GET /relatorio/mensal?mes=YYYY-MM (ou ?ano=YYYY) — tudo que entrou e tudo
// que saiu no mês ou no ano. Entradas = vendas do salão (pelo fechamento) +
// delivery entregue (pelo momento da entrega). Gorjeta não é receita: vai à
// parte. Desconto já está descontado do total das vendas. No ano, o detalhe
// vem mês a mês (porMes); no mês, dia a dia (porDia). Entre datas
// (?de=AAAA-MM-DD&ate=AAAA-MM-DD, pedido dos donos de 04/11/2026): dia a dia,
// ou mês a mês se passar de 3 meses.
app.get("/relatorio/mensal", authMiddleware(["dono"]), async (req, res) => {
  const entreDatas = req.query.de !== undefined || req.query.ate !== undefined;
  const lim = entreDatas
    ? (/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.de)) && /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.ate)) ? periodoDaConsulta({ de: req.query.de, ate: req.query.ate }) : null)
    : req.query.ano !== undefined ? periodoDaConsulta({ ano: req.query.ano }) : limitesDoMes(req.query.mes);
  if (!lim) return res.status(400).json({ erro: entreDatas ? "Informe de=AAAA-MM-DD e ate=AAAA-MM-DD (até 3 anos)" : req.query.ano !== undefined ? "Informe ano=AAAA" : "Informe mes=AAAA-MM" });
  const anual = req.query.ano !== undefined || lim.agrupar === "mes";   // detalhe mês a mês
  const chavePeriodo = (d) => (anual ? diaBrasilia(d).slice(0, 7) : diaBrasilia(d));
  try {
    const [vendas, pedidos, despesas, perdasMes, consumoEquipe] = await Promise.all([
      VendaSalaoDB.find({ fechamento: { $gte: lim.inicio, $lt: lim.fim } }).lean(),
      PedidoDB.find({ status: "entregue", $or: [
        { entregueEm: { $gte: lim.inicio, $lt: lim.fim } },
        { entregueEm: null, horario: { $gte: lim.inicio, $lt: lim.fim } },
      ] }).lean(),
      DespesaDB.find({ data: { $gte: lim.inicio, $lt: lim.fim } }).sort({ data: 1, createdAt: 1 }).lean(),
      MovEstoqueDB.find({ tipo: "perda", horario: { $gte: lim.inicio, $lt: lim.fim } }).select("quantidade custoUnitario horario").lean(),
      ConsumoInternoDB.find({ data: { $gte: lim.inicio, $lt: lim.fim } }).lean(),
    ]);

    const porDia = {};
    const dia = (d) => { const k = chavePeriodo(d); if (!porDia[k]) porDia[k] = { dia: k, salao: 0, delivery: 0, gastos: 0, perdas: 0 }; return porDia[k]; };
    const porForma = { pix: 0, cartao: 0, dinheiro: 0, outros: 0 };
    const somarForma = (tipo, valor) => { porForma[["pix", "cartao", "dinheiro"].includes(tipo) ? tipo : "outros"] += Number(valor) || 0; };

    let salao = 0, gorjetas = 0, descontos = 0;
    for (const v of vendas) {
      const t = Number(v.total) || 0;
      salao += t; gorjetas += Number(v.gorjeta) || 0; descontos += Number(v.desconto) || 0;
      dia(v.fechamento).salao += t;
      if (Array.isArray(v.pagamentos) && v.pagamentos.length) {
        // Gorjeta paga junto: a soma dos pagamentos passa do total; a receita e o total
        const somaPg = v.pagamentos.reduce((s, p) => s + (Number(p.valor) || 0), 0) || 1;
        for (const p of v.pagamentos) somarForma(p.tipo, (Number(p.valor) || 0) * (t / somaPg));
      } else somarForma(v.pagamento, t);
    }
    let delivery = 0;
    for (const p of pedidos) {
      const t = Number(p.total) || 0;
      delivery += t; descontos += Number(p.desconto) || 0;
      dia(p.entregueEm || p.horario).delivery += t;
      somarForma(p.pagamento, t);
    }

    const tipos = {};
    let gastos = 0;
    for (const d of despesas) {
      gastos += d.valor;
      dia(d.data).gastos += d.valor;
      if (!tipos[d.tipo]) tipos[d.tipo] = { tipo: d.tipo, total: 0, qtd: 0 };
      tipos[d.tipo].total += d.valor; tipos[d.tipo].qtd++;
    }

    for (const m of perdasMes) dia(m.horario).perdas += (m.quantidade || 0) * (m.custoUnitario || 0);

    const equipe = await relatorioEquipe(consumoEquipe);
    const entradas = arred(salao + delivery);
    const periodos = Object.values(porDia).sort((a, b) => a.dia.localeCompare(b.dia))
      .map(d => ({ ...d, salao: arred(d.salao), delivery: arred(d.delivery), gastos: arred(d.gastos), perdas: arred(d.perdas), entradas: arred(d.salao + d.delivery) }));
    res.json({
      mes: entreDatas || anual ? undefined : req.query.mes,
      ano: !entreDatas && anual ? String(req.query.ano) : undefined,
      de: entreDatas ? req.query.de : undefined, ate: entreDatas ? req.query.ate : undefined,
      inicio: lim.inicio, fim: lim.fim,
      entradas: {
        total: entradas, salao: arred(salao), delivery: arred(delivery),
        qtdVendas: vendas.length, qtdDelivery: pedidos.length,
        gorjetas: arred(gorjetas), descontos: arred(descontos),
        porForma: Object.fromEntries(Object.entries(porForma).map(([k, v]) => [k, arred(v)])),
      },
      gastos: {
        total: arred(gastos), qtd: despesas.length,
        porTipo: Object.values(tipos).map(t => ({ ...t, total: arred(t.total) })).sort((a, b) => b.total - a.total),
        lista: despesas,
      },
      // Informativo: a mercadoria perdida já foi paga (está nos gastos);
      // aqui é quanto dela virou prejuízo. Não entra no resultado.
      perdas: {
        custo: arred(perdasMes.reduce((s, m) => s + (m.quantidade || 0) * (m.custoUnitario || 0), 0)),
        lancamentos: perdasMes.length,
      },
      // Informativo: consumo da equipe (não é venda). Valor = o que a dona
      // definiu para cobrar; sem valor definido, conta só itens.
      consumoEquipe: {
        lancamentos: equipe.lancamentos, itens: equipe.itensTotal,
        donos: equipe.donos.total, funcionarios: equipe.funcionarios.total,
        porPessoa: equipe.porPessoa.map(p => ({ pessoa: p.pessoa, tipo: p.tipo, itens: p.itens, total: p.total })),
      },
      resultado: arred(entradas - gastos),
      ...(anual ? { porMes: periodos.map(({ dia: mes, ...r }) => ({ mes, ...r })) } : { porDia: periodos }),
    });
  } catch (e) {
    console.error("Erro no relatorio mensal:", e.message);
    res.status(500).json({ erro: "Erro ao montar o relatório do mês" });
  }
});

// Calcula lucro cruzando vendas com custo cadastrado no estoque
app.get("/relatorio/lucro", authMiddleware(["dono"]), async (req, res) => {
  try {
    const { de, ate } = req.query;
    const filtro = {};
    if (de) filtro.fechamento = { $gte: new Date(de) };
    if (ate) filtro.fechamento = { ...(filtro.fechamento||{}), $lte: new Date(ate) };

    const [vendas, estoques] = await Promise.all([
      VendaSalaoDB.find(filtro).lean(),
      EstoqueDB.find({ ativo: true }).lean(),
    ]);

    // Mapeia nome do item → custo por unidade vendida
    const custoMap = {};
    estoques.forEach(e => {
      (e.cardapioNomes||[]).forEach(nome => {
        custoMap[nome.toLowerCase()] = {
          custo: (e.custoPorUnidade||0) * (e.consumoPorVenda||1),
          estoqueNome: e.nome,
        };
      });
    });

    let faturamento = 0, custoTotal = 0, semCusto = [];
    const porDia = {}; // "YYYY-MM-DD" → { faturamento, custo, lucro }
    const porItem = {}; // nome → { qty, faturamento, custo, lucro }

    vendas.forEach(v => {
      const dia = new Date(v.fechamento).toISOString().slice(0,10);
      if (!porDia[dia]) porDia[dia] = { faturamento:0, custo:0, lucro:0 };

      (v.itens||[]).forEach(it => {
        const qty = it.qty || 1;
        const receita = it.preco * qty;
        const custoInfo = custoMap[it.nome?.toLowerCase()];
        const custo = custoInfo ? custoInfo.custo * qty : 0;
        const lucro = receita - custo;

        faturamento += receita;
        custoTotal += custo;
        porDia[dia].faturamento += receita;
        porDia[dia].custo += custo;
        porDia[dia].lucro += lucro;

        if (!custoInfo && !semCusto.includes(it.nome)) semCusto.push(it.nome);

        if (!porItem[it.nome]) porItem[it.nome] = { nome:it.nome, qty:0, faturamento:0, custo:0, lucro:0, temCusto:!!custoInfo };
        porItem[it.nome].qty += qty;
        porItem[it.nome].faturamento += receita;
        porItem[it.nome].custo += custo;
        porItem[it.nome].lucro += lucro;
      });
    });

    const lucroTotal = faturamento - custoTotal;
    const margem = faturamento > 0 ? (lucroTotal / faturamento) * 100 : 0;

    res.json({
      faturamento: parseFloat(faturamento.toFixed(2)),
      custoTotal:  parseFloat(custoTotal.toFixed(2)),
      lucroTotal:  parseFloat(lucroTotal.toFixed(2)),
      margem:      parseFloat(margem.toFixed(1)),
      porDia: Object.entries(porDia)
        .map(([dia, d]) => ({ dia, ...d, lucro: parseFloat(d.lucro.toFixed(2)), faturamento: parseFloat(d.faturamento.toFixed(2)), custo: parseFloat(d.custo.toFixed(2)) }))
        .sort((a,b) => a.dia.localeCompare(b.dia)),
      porItem: Object.values(porItem)
        .map(i => ({ ...i, faturamento:parseFloat(i.faturamento.toFixed(2)), custo:parseFloat(i.custo.toFixed(2)), lucro:parseFloat(i.lucro.toFixed(2)) }))
        .sort((a,b) => b.lucro - a.lucro),
      semCusto,
    });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// ── GARÇONS API ───────────────────────────────────────────────
app.get("/garcons", authMiddleware(["dono"]), async (req, res) => {
  try {
    const lista = await GarcomDB.find().lean();
    res.json(lista.map(g => ({ ...g, pin: undefined }))); // nunca expõe o PIN
  } catch { res.json([]); }
});

app.post("/garcons", authMiddleware(["dono"]), async (req, res) => {
  const { nome, pin } = req.body;
  if (!nome || !pin) return res.status(400).json({ erro: "nome e pin são obrigatórios" });
  if (!/^\d{4}$/.test(pin)) return res.status(400).json({ erro: "PIN deve ter exatamente 4 dígitos" });
  try {
    // Impede escalacao de privilegio: garcom com PIN de dono/caixa logaria como admin
    const pinsAdmin = await getPinsAdmin();
    if (pin === pinsAdmin.dono || pin === pinsAdmin.garcom) {
      return res.status(400).json({ erro: "Esse PIN ja e do administrador ou do salao. Escolha outro." });
    }
    const existe = await GarcomDB.findOne({ pin });
    if (existe) return res.status(400).json({ erro: "Esse PIN já está em uso por outro garçom" });
    const garcom = await GarcomDB.create({ nome: nome.trim(), pin, ativo: true });
    const obj = garcom.toObject(); delete obj.pin;
    res.status(201).json(obj);
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

app.put("/garcons/:id", authMiddleware(["dono"]), async (req, res) => {
  const { nome, pin, ativo } = req.body;
  const update = {};
  if (nome) update.nome = nome.trim();
  // Coerce explicito: a string "false" vinda do JSON gravava true no boolean
  if (ativo !== undefined) update.ativo = (ativo === true || ativo === "true");
  try {
    if (pin) {
      if (!/^\d{4}$/.test(pin)) return res.status(400).json({ erro: "PIN inválido" });
      // Impede escalacao de privilegio via troca de PIN
      const pinsAdmin = await getPinsAdmin();
      if (pin === pinsAdmin.dono || pin === pinsAdmin.garcom) {
        return res.status(400).json({ erro: "Esse PIN ja e do administrador ou do salao. Escolha outro." });
      }
      const existe = await GarcomDB.findOne({ pin, _id: { $ne: req.params.id } });
      if (existe) return res.status(400).json({ erro: "PIN já em uso" });
      update.pin = pin;
    }
    const g = await GarcomDB.findByIdAndUpdate(req.params.id, update, { new: true }).lean();
    if (!g) return res.status(404).json({ erro: "Garçom não encontrado" });
    const obj = { ...g }; delete obj.pin;
    res.json(obj);
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

app.delete("/garcons/:id", authMiddleware(["dono"]), async (req, res) => {
  try { await GarcomDB.findByIdAndDelete(req.params.id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ erro: e.message }); }
});

// Relatório de desempenho por garçom
app.get("/garcons/relatorio", authMiddleware(["dono"]), async (req, res) => {
  try {
    const { de, ate } = req.query;
    const filtro = {};
    if (de) filtro.fechamento = { $gte: new Date(de) };
    if (ate) filtro.fechamento = { ...(filtro.fechamento || {}), $lte: new Date(ate) };

    const vendas = await VendaSalaoDB.find(filtro).lean();
    const porGarcom = {};

    vendas.forEach(v => {
      const nome = v.garcom && v.garcom !== "—" ? v.garcom : null;
      if (!nome) return;
      if (!porGarcom[nome]) porGarcom[nome] = { nome, vendas: 0, total: 0, gorjeta: 0, mesas: new Set(), itens: {} };
      porGarcom[nome].vendas += 1;
      porGarcom[nome].total += v.total || 0;
      porGarcom[nome].gorjeta += Number(v.gorjeta) || 0;
      porGarcom[nome].mesas.add(v.mesa);
      (v.itens || []).forEach(it => {
        porGarcom[nome].itens[it.nome] = (porGarcom[nome].itens[it.nome] || 0) + (it.qty || 1);
      });
    });

    const resultado = Object.values(porGarcom).map(g => ({
      nome: g.nome,
      vendas: g.vendas,
      total: parseFloat(g.total.toFixed(2)),
      gorjeta: parseFloat(g.gorjeta.toFixed(2)),
      mesas: g.mesas.size,
      ticketMedio: g.vendas > 0 ? parseFloat((g.total / g.vendas).toFixed(2)) : 0,
      itemMaisVendido: Object.entries(g.itens).sort((a,b)=>b[1]-a[1])[0]?.[0] || "—",
    })).sort((a,b) => b.total - a.total);

    res.json(resultado);
  } catch (e) { res.json([]); }
});

// ── FECHAMENTO DO DIA API ─────────────────────────────────────
// Tudo que aconteceu num período de caixa [inicio, fim): vendas, delivery,
// formas de pagamento e garçons. Usado pelo "Fechar caixa" e pela
// conferência da gaveta, para os dois sempre baterem.
async function resumoDoPeriodo(inicio, fim) {
  // Pedidos delivery entregues neste periodo. Conta pelo momento da entrega;
  // pedido antigo (sem entregueEm) conta pelo horario em que foi feito.
  const pedidosHoje = await PedidoDB.find({ status: "entregue", $or: [
    { entregueEm: { $gte: inicio, $lt: fim } },
    { entregueEm: null, horario: { $gte: inicio, $lt: fim } },
  ] }).lean();
  const totalDelivery = pedidosHoje.reduce((s, p) => s + (p.total || 0), 0);

  const vendasHoje = await VendaSalaoDB.find({ fechamento: { $gte: inicio, $lt: fim } }).lean();
  const totalSalao = vendasHoje.reduce((s, v) => s + (v.total || 0), 0);
  const totalGorjetas = vendasHoje.reduce((s, v) => s + (Number(v.gorjeta) || 0), 0);
  // Cortesia nao e faturamento nem entrou no caixa: so mostra quanto a casa deu
  const totalCortesias = vendasHoje.reduce((s, v) => s + (Number(v.cortesia) || 0), 0);
  // Troco em dinheiro de quem passou a mais no cartão/Pix: saiu da gaveta
  const totalDevolvido = vendasHoje.reduce((s, v) => s + (Number(v.dinheiroDevolvido) || 0), 0);

  // Por forma de pagamento. Comanda dividida entra em cada forma pelo valor
  // que coube a ela. O dinheiro já é líquido do troco (o que ficou na gaveta).
  const porPagamento = { pix: 0, cartao: 0, dinheiro: 0 };
  let dinheiroSalao = 0;
  vendasHoje.forEach(v => {
    const partes = Array.isArray(v.pagamentos) && v.pagamentos.length
      ? v.pagamentos
      : [{ tipo: v.pagamento || "dinheiro", valor: v.total || 0 }];
    partes.forEach(p => {
      if (!FORMAS_PAGAMENTO.includes(p.tipo)) return;
      porPagamento[p.tipo] += Number(p.valor) || 0;
      if (p.tipo === "dinheiro") dinheiroSalao += Number(p.valor) || 0;
    });
  });
  // Delivery entra pela forma que o caixa marcou no cartao. Sem marcacao,
  // vai para deliverySemForma: a conta continua fechando e a dona ve o que
  // ficou faltando marcar.
  let deliverySemForma = 0, dinheiroDelivery = 0;
  pedidosHoje.forEach(p => {
    if (FORMAS_PAGAMENTO.includes(p.pagamento)) {
      porPagamento[p.pagamento] += p.total || 0;
      if (p.pagamento === "dinheiro") dinheiroDelivery += p.total || 0;
    } else deliverySemForma += p.total || 0;
  });

  const gMap = {};
  vendasHoje.forEach(v => {
    const g = v.garcom && v.garcom !== "—" ? v.garcom : "Sem garçom";
    if (!gMap[g]) gMap[g] = { nome: g, vendas: 0, total: 0, gorjeta: 0 };
    gMap[g].vendas += 1;
    gMap[g].total += v.total || 0;
    gMap[g].gorjeta += Number(v.gorjeta) || 0;
  });
  Object.values(gMap).forEach(g => { g.gorjeta = parseFloat(g.gorjeta.toFixed(2)); });
  const porGarcom = Object.values(gMap).sort((a, b) => b.total - a.total);

  return { pedidosHoje, vendasHoje, totalDelivery, totalSalao, totalGorjetas, totalCortesias, totalDevolvido, porPagamento, deliverySemForma, dinheiroSalao, dinheiroDelivery, porGarcom };
}

// Conferência da gaveta do período: fundo de abertura + dinheiro das vendas
// + reforços − retiradas − gastos pagos com dinheiro da gaveta = esperado.
async function conferenciaDoCaixa(inicio, fim, resumo) {
  const [movimentos, gastos, equipeBruto] = await Promise.all([
    CaixaMovimentoDB.find({ data: { $gte: inicio, $lt: fim } }).sort({ data: 1 }).lean(),
    DespesaDB.find({ doCaixa: true, data: { $gte: inicio, $lt: fim } }).sort({ data: 1 }).lean(),
    // Consumo da equipe com baixa "dinheiro": o dinheiro entrou na gaveta na
    // hora da baixa (pedido do usuário, 22/10/2026). Desfazer a baixa tira daqui.
    ConsumoInternoDB.find({ formaPagamento: "dinheiro", pagoEm: { $gte: inicio, $lt: fim } }).lean(),
  ]);
  const equipe = await completarRegistrosEquipe(equipeBruto);
  const abertura = movimentos.filter(m => m.tipo === "abertura").pop();   // a última vale
  const reforcos = movimentos.filter(m => m.tipo === "reforco");
  const retiradas = movimentos.filter(m => m.tipo === "retirada");
  const soma = (l) => arred(l.reduce((s, m) => s + (Number(m.valor) || 0), 0));
  const c = {
    abertura: abertura ? arred(abertura.valor) : null,
    aberturaEm: abertura ? abertura.data : null,
    dinheiroSalao: arred(resumo.dinheiroSalao),
    dinheiroDelivery: arred(resumo.dinheiroDelivery),
    reforcos: soma(reforcos),
    retiradas: soma(retiradas),
    gastosDoCaixa: soma(gastos),
    equipeDinheiro: arred(equipe.reduce((s, r) => s + valorEfetivo(r), 0)),
    dinheiroDevolvido: arred(resumo.totalDevolvido || 0),
    movimentos: [
      ...movimentos.filter(m => m.tipo !== "abertura").map(m => ({ id: m._id, tipo: m.tipo, valor: m.valor, motivo: m.motivo, data: m.data })),
      ...gastos.map(g => ({ id: g._id, tipo: "gasto", valor: g.valor, motivo: [g.tipo, g.descricao].filter(Boolean).join(" — "), data: g.data })),
      ...equipe.map(r => ({ id: r._id, tipo: "equipe", valor: valorEfetivo(r), motivo: `Consumo da equipe pago: ${r.pessoa || "sem nome"}`, data: r.pagoEm })),
      ...(resumo.vendasHoje || []).filter(v => Number(v.dinheiroDevolvido) > 0).map(v => ({
        id: v._id, tipo: "devolvido", valor: arred(v.dinheiroDevolvido),
        motivo: `Troco em dinheiro · ${v.mesa ? "mesa " + v.mesa : "salão"}${v.cliente && v.cliente !== "—" ? " (" + v.cliente + ")" : ""}`, data: v.fechamento,
      })),
    ].sort((a, b) => new Date(a.data) - new Date(b.data)),
  };
  const base = (c.abertura || 0) + c.dinheiroSalao + c.reforcos + c.equipeDinheiro - c.retiradas - c.gastosDoCaixa - c.dinheiroDevolvido;
  c.esperadoSemDelivery = arred(base);
  c.esperadoComDelivery = arred(base + c.dinheiroDelivery);
  return c;
}

const lerValorCaixa = (v) => {
  const n = typeof v === "string" ? parseFloat(v.replace(/[R$\s]/g, "").replace(/\./g, "").replace(",", ".")) : Number(v);
  return Number.isFinite(n) ? arred(n) : NaN;
};

// GET /caixa/conferencia — como está a gaveta agora (período aberto)
app.get("/caixa/conferencia", authMiddleware(["dono"]), async (req, res) => {
  try {
    const { inicio } = await periodoAbertoDoCaixa();
    const agora = new Date();
    const resumo = await resumoDoPeriodo(inicio, agora);
    const c = await conferenciaDoCaixa(inicio, agora, resumo);
    res.json({ inicio, agora, ...c });
  } catch (e) {
    console.error("Erro na conferencia do caixa:", e.message);
    res.status(500).json({ erro: "Erro ao montar a conferência do caixa" });
  }
});

// POST /caixa/abrir { valor } — fundo de troco do período. Abrir de novo no
// mesmo período corrige o valor (não cria outra abertura).
app.post("/caixa/abrir", authMiddleware(["dono"]), async (req, res) => {
  const valor = lerValorCaixa(req.body?.valor);
  if (!Number.isFinite(valor) || valor < 0) return res.status(400).json({ erro: "Informe quanto tem na gaveta (pode ser 0)" });
  if (valor > 100000) return res.status(400).json({ erro: "Valor alto demais; confira" });
  try {
    const { inicio } = await periodoAbertoDoCaixa();
    const existente = await CaixaMovimentoDB.findOne({ tipo: "abertura", data: { $gte: inicio } }).sort({ data: -1 });
    const quem = req.user?.nome || req.user?.role || "";
    if (existente) {
      existente.valor = valor; existente.criadoPor = quem;
      await existente.save();
      return res.json({ ok: true, corrigido: true, abertura: existente });
    }
    const abertura = await CaixaMovimentoDB.create({ tipo: "abertura", valor, motivo: "Fundo de troco", criadoPor: quem });
    res.status(201).json({ ok: true, abertura });
  } catch (e) {
    console.error("Erro ao abrir caixa:", e.message);
    res.status(500).json({ erro: "Erro ao abrir o caixa" });
  }
});

// POST /caixa/movimento { tipo: retirada|reforco, valor, motivo, gasto?: { tipo } }
// "Pagar motoboy" e compras são gastos de verdade: com `gasto`, vira um
// lançamento em Gastos pago com dinheiro da gaveta (sai do esperado igual).
app.post("/caixa/movimento", authMiddleware(["dono"]), async (req, res) => {
  const { tipo, motivo, gasto } = req.body || {};
  const valor = lerValorCaixa(req.body?.valor);
  if (!["retirada", "reforco"].includes(tipo)) return res.status(400).json({ erro: "Tipo deve ser retirada ou reforco" });
  if (!Number.isFinite(valor) || valor <= 0) return res.status(400).json({ erro: "Informe o valor" });
  if (valor > 100000) return res.status(400).json({ erro: "Valor alto demais; confira" });
  const quem = req.user?.nome || req.user?.role || "";
  try {
    if (tipo === "retirada" && gasto && typeof gasto === "object") {
      const tipoGasto = String(gasto.tipo || "Outro").trim().slice(0, 40) || "Outro";
      const d = await DespesaDB.create({ data: new Date(), tipo: tipoGasto, descricao: String(motivo || "").trim().slice(0, 200), valor, doCaixa: true, criadoPor: quem });
      return res.status(201).json({ ok: true, gasto: d });
    }
    const m = await CaixaMovimentoDB.create({ tipo, valor, motivo: String(motivo || "").trim().slice(0, 120), criadoPor: quem });
    res.status(201).json({ ok: true, movimento: m });
  } catch (e) {
    console.error("Erro no movimento de caixa:", e.message);
    res.status(500).json({ erro: "Erro ao registrar o movimento" });
  }
});

// DELETE /caixa/movimento/:id — só do período ainda aberto
app.delete("/caixa/movimento/:id", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Id inválido" });
  try {
    const { inicio } = await periodoAbertoDoCaixa();
    const m = await CaixaMovimentoDB.findOne({ _id: req.params.id, tipo: { $ne: "abertura" }, data: { $gte: inicio } });
    if (!m) return res.status(404).json({ erro: "Movimento não encontrado neste caixa" });
    await m.deleteOne();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

app.post("/fechamento-dia", authMiddleware(["dono"]), async (req, res) => {
  try {
    const { obs, criadoPor, contado, deliveryNaGaveta } = req.body;
    // Fecha o periodo que estava aberto: do fim do ultimo fechamento ate
    // AGORA. Nada vira sozinho no relogio — quem define o corte e o botao.
    const { inicio: hoje } = await periodoAbertoDoCaixa();
    const amanha = new Date();              // o corte e o instante do clique
    const dataStr = diaOperacional(amanha); // rotulo do expediente, so para exibir

    const r = await resumoDoPeriodo(hoje, amanha);
    const { pedidosHoje, vendasHoje, totalDelivery, totalSalao, totalGorjetas, totalCortesias, porPagamento, deliverySemForma, porGarcom } = r;

    // Fechar sem movimento nenhum so cria registro zerado no historico e
    // confunde a conferencia depois. Melhor recusar e dizer por que.
    if (!pedidosHoje.length && !vendasHoje.length) {
      return res.status(400).json({
        erro: "Nenhum movimento desde o último fechamento. Não há o que fechar.",
        desde: hoje,
      });
    }

    // Conferência da gaveta. O contado é opcional: nunca trava o fechamento.
    const c = await conferenciaDoCaixa(hoje, amanha, r);
    const naGaveta = deliveryNaGaveta !== false && deliveryNaGaveta !== "false";
    const esperado = naGaveta ? c.esperadoComDelivery : c.esperadoSemDelivery;
    const contadoN = contado === undefined || contado === null || contado === "" ? null : lerValorCaixa(contado);
    if (contadoN !== null && !Number.isFinite(contadoN)) return res.status(400).json({ erro: "Valor contado inválido" });

    const fechamento = await FechamentoDB.create({
      data: new Date(), dataStr,
      periodoInicio: hoje, periodoFim: amanha,
      totalDelivery: parseFloat(totalDelivery.toFixed(2)),
      totalSalao: parseFloat(totalSalao.toFixed(2)),
      totalGeral: parseFloat((totalDelivery + totalSalao).toFixed(2)),
      pedidosDelivery: pedidosHoje.length,
      vendasSalao: vendasHoje.length,
      totalGorjetas: parseFloat(totalGorjetas.toFixed(2)),
      totalCortesias: parseFloat(totalCortesias.toFixed(2)),
      porPagamento: {
        pix: parseFloat(porPagamento.pix.toFixed(2)),
        cartao: parseFloat(porPagamento.cartao.toFixed(2)),
        dinheiro: parseFloat(porPagamento.dinheiro.toFixed(2)),
      },
      deliverySemForma: parseFloat(deliverySemForma.toFixed(2)),
      porGarcom,
      caixa: {
        abertura: c.abertura, dinheiroSalao: c.dinheiroSalao, dinheiroDelivery: c.dinheiroDelivery, deliveryNaGaveta: naGaveta,
        reforcos: c.reforcos, retiradas: c.retiradas, gastosDoCaixa: c.gastosDoCaixa, equipeDinheiro: c.equipeDinheiro, dinheiroDevolvido: c.dinheiroDevolvido,
        esperado, contado: contadoN, diferenca: contadoN === null ? null : arred(contadoN - esperado),
        movimentos: c.movimentos,
      },
      obs: obs || "",
      criadoPor: criadoPor || "admin",
    });

    res.status(201).json(fechamento);
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// GET /caixa/periodo — desde quando o caixa esta aberto. O painel mostra
// isso para nao restar duvida sobre o que os numeros da tela cobrem.
app.get("/caixa/periodo", authMiddleware(["dono"]), async (req, res) => {
  const { inicio, ultimo } = await periodoAbertoDoCaixa();
  res.json({
    inicio,
    agora: new Date(),
    nuncaFechou: !ultimo,
    ultimoFechamento: ultimo ? { data: ultimo.data, dataStr: ultimo.dataStr, totalGeral: ultimo.totalGeral } : null,
  });
});

app.get("/fechamento-dia", authMiddleware(["dono"]), async (req, res) => {
  try {
    const lista = await FechamentoDB.find().sort({ data: -1 }).limit(90).lean();
    res.json(lista);
  } catch { res.json([]); }
});

app.get("/fechamento-dia/:dataStr", authMiddleware(["dono"]), async (req, res) => {
  try {
    const f = await FechamentoDB.findOne({ dataStr: req.params.dataStr }).lean();
    if (!f) return res.status(404).json({ erro: "Fechamento não encontrado" });
    res.json(f);
  } catch (e) { res.status(500).json({ erro: e.message }); }
});




// ── CÓDIGO IBGE DOS MUNICÍPIOS ────────────────────────────────
// Busca na API pública do IBGE em vez de manter tabela fixa no código.
// Tabela digitada à mão erra: num projeto anterior, "IBAITI" estava
// mapeado para 4109609, que é Guaratuba — a SEFAZ rejeitaria a nota.

const cacheMunicipios = new Map();   // uf -> { lista, buscadoEm }
const CACHE_MUNICIPIOS_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias

// Remove acentos e normaliza para comparar "sao jose" com "São José"
function normalizarTexto(t) {
  return String(t || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
}

async function listarMunicipiosUF(uf) {
  const chave = String(uf || "").toUpperCase();
  if (!/^[A-Z]{2}$/.test(chave)) throw new Error("UF invalida");

  const cached = cacheMunicipios.get(chave);
  if (cached && Date.now() - cached.buscadoEm < CACHE_MUNICIPIOS_MS) return cached.lista;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  let resp;
  try {
    resp = await fetch(
      `https://servicodados.ibge.gov.br/api/v1/localidades/estados/${chave}/municipios`,
      { signal: ctrl.signal }
    );
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) throw new Error(`IBGE respondeu ${resp.status}`);

  const dados = await resp.json();
  if (!Array.isArray(dados)) throw new Error("Resposta inesperada do IBGE");

  const lista = dados.map(m => ({ codigo: String(m.id), nome: m.nome }))
                     .sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
  cacheMunicipios.set(chave, { lista, buscadoEm: Date.now() });
  return lista;
}

// GET /fiscal/municipios?uf=PR&busca=ibaiti
app.get("/fiscal/municipios", authMiddleware(["dono"]), async (req, res) => {
  const { uf = "PR", busca = "" } = req.query;
  try {
    const lista = await listarMunicipiosUF(uf);
    const termo = normalizarTexto(busca);
    if (!termo) return res.json(lista.slice(0, 50));

    // Prefixo primeiro, depois contém — quem digita "ibai" quer Ibaiti no topo
    const comecam = [];
    const contem = [];
    for (const m of lista) {
      const n = normalizarTexto(m.nome);
      if (n.startsWith(termo)) comecam.push(m);
      else if (n.includes(termo)) contem.push(m);
    }
    res.json([...comecam, ...contem].slice(0, 20));
  } catch (e) {
    console.error("Erro ao consultar municipios IBGE:", e.message);
    res.status(502).json({ erro: "Nao foi possivel consultar o IBGE agora. Digite o codigo manualmente." });
  }
});

// ══════════════════════════════════════════════════════════════
// CERTIFICADO DIGITAL A1 — armazenamento cifrado
// ══════════════════════════════════════════════════════════════
// O .pfx e a senha ficam cifrados no MongoDB com AES-256-GCM.
// A chave de cifra vive SÓ na env var CERT_ENCRYPTION_KEY, nunca no banco.
// Assim um dump do Mongo, sozinho, não permite assinar nada em nome da empresa.

function getChaveCifra() {
  const hex = process.env.CERT_ENCRYPTION_KEY || "";
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(
      "CERT_ENCRYPTION_KEY ausente ou invalida. " +
      "Gere com: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\" " +
      "e coloque no .env do backend."
    );
  }
  return Buffer.from(hex, "hex");
}

// AES-256-GCM: além de cifrar, autentica — se o dado for adulterado no banco,
// o decifrar falha em vez de devolver lixo.
function cifrar(textoOuBuffer) {
  const chave = getChaveCifra();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", chave, iv);
  const dados = Buffer.isBuffer(textoOuBuffer) ? textoOuBuffer : Buffer.from(String(textoOuBuffer), "utf8");
  const cifrado = Buffer.concat([cipher.update(dados), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString("base64"), tag: tag.toString("base64"), dados: cifrado.toString("base64") };
}

function decifrar(pacote, comoBuffer = false) {
  const chave = getChaveCifra();
  const decipher = crypto.createDecipheriv("aes-256-gcm", chave, Buffer.from(pacote.iv, "base64"));
  decipher.setAuthTag(Buffer.from(pacote.tag, "base64"));
  const aberto = Buffer.concat([decipher.update(Buffer.from(pacote.dados, "base64")), decipher.final()]);
  return comoBuffer ? aberto : aberto.toString("utf8");
}

// ── Leitura do PKCS#12 ────────────────────────────────────────
// Abre o .pfx de verdade. Se a senha estiver errada, o forge lança —
// é assim que validamos de fato (em vez de só aceitar e quebrar depois).
function lerCertificadoA1(pfxBuffer, senha) {
  const p12Der = forge.util.createBuffer(pfxBuffer.toString("binary"));
  const p12Asn1 = forge.asn1.fromDer(p12Der);
  let p12;
  try {
    p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, senha);
  } catch (e) {
    throw new Error("Senha do certificado incorreta ou arquivo invalido.");
  }

  // Certificado X.509
  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
  if (!certBags.length) throw new Error("Nenhum certificado encontrado no arquivo.");
  const cert = certBags[0].cert;

  // Chave privada
  const keyBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]
              || p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag]
              || [];
  if (!keyBags.length) throw new Error("Chave privada nao encontrada no certificado.");
  const chavePrivada = keyBags[0].key;

  // O CNPJ costuma vir no CN no formato "RAZAO SOCIAL:00000000000000"
  const cn = cert.subject.getField("CN")?.value || "";
  const cnpjMatch = cn.match(/:(\d{14})$/);

  return {
    cert,
    chavePrivada,
    pemCertificado: forge.pki.certificateToPem(cert),
    pemChave: forge.pki.privateKeyToPem(chavePrivada),
    titular: cn.split(":")[0] || cn,
    cnpj: cnpjMatch ? cnpjMatch[1] : "",
    validoDe: cert.validity.notBefore,
    validoAte: cert.validity.notAfter,
    emissor: cert.issuer.getField("CN")?.value || "",
  };
}

// Carrega o certificado do banco já decifrado e pronto para assinar.
// Usado na hora de emitir a nota.
async function carregarCertificado() {
  const doc = await ConfigDB.findOne({ chave: "certificado" }).lean();
  if (!doc?.valor?.pfx) throw new Error("Certificado A1 nao configurado.");
  const pfxBuffer = decifrar(doc.valor.pfx, true);
  const senha = decifrar(doc.valor.senha);
  return lerCertificadoA1(pfxBuffer, senha);
}

// ── ROTAS ─────────────────────────────────────────────────────

// POST /fiscal/certificado — upload do .pfx em base64 + senha
app.post("/fiscal/certificado", authMiddleware(["dono"]), async (req, res) => {
  const { certBase64, senha } = req.body || {};
  if (!certBase64 || typeof certBase64 !== "string") return res.status(400).json({ erro: "Envie o arquivo do certificado (base64)" });
  if (!senha || typeof senha !== "string") return res.status(400).json({ erro: "Informe a senha do certificado" });

  let pfxBuffer;
  try {
    pfxBuffer = Buffer.from(certBase64, "base64");
  } catch {
    return res.status(400).json({ erro: "Arquivo invalido" });
  }
  if (!pfxBuffer.length) return res.status(400).json({ erro: "Arquivo vazio" });
  if (pfxBuffer.length > 512 * 1024) return res.status(400).json({ erro: "Arquivo muito grande para um certificado A1" });

  // Valida de verdade: abre o PKCS#12 com a senha informada
  let info;
  try {
    info = lerCertificadoA1(pfxBuffer, senha);
  } catch (e) {
    return res.status(400).json({ erro: e.message });
  }

  const agora = new Date();
  if (info.validoAte < agora) {
    return res.status(400).json({ erro: `Certificado vencido em ${info.validoAte.toLocaleDateString("pt-BR")}` });
  }

  try {
    await ConfigDB.updateOne(
      { chave: "certificado" },
      {
        valor: {
          pfx: cifrar(pfxBuffer),
          senha: cifrar(senha),
          // Metadados em claro: não são segredo e evitam decifrar só para exibir
          titular: info.titular,
          cnpj: info.cnpj,
          emissor: info.emissor,
          validoDe: info.validoDe,
          validoAte: info.validoAte,
          atualizadoEm: agora,
        },
      },
      { upsert: true }
    );
  } catch (e) {
    // Falha típica aqui é CERT_ENCRYPTION_KEY ausente
    console.error("Erro ao salvar certificado:", e.message);
    return res.status(500).json({ erro: e.message });
  }

  const diasRestantes = Math.floor((info.validoAte - agora) / 86400000);
  res.json({
    ok: true,
    titular: info.titular,
    cnpj: info.cnpj,
    emissor: info.emissor,
    validoAte: info.validoAte,
    diasRestantes,
  });
});

// GET /fiscal/certificado — status (nunca devolve o .pfx nem a senha)
app.get("/fiscal/certificado", authMiddleware(["dono"]), async (req, res) => {
  try {
    const doc = await ConfigDB.findOne({ chave: "certificado" }).lean();
    if (!doc?.valor?.pfx) return res.json({ configurado: false });

    const v = doc.valor;
    const validoAte = v.validoAte ? new Date(v.validoAte) : null;
    const diasRestantes = validoAte ? Math.floor((validoAte - new Date()) / 86400000) : null;

    res.json({
      configurado: true,
      titular: v.titular || "",
      cnpj: v.cnpj || "",
      emissor: v.emissor || "",
      validoDe: v.validoDe || null,
      validoAte: v.validoAte || null,
      diasRestantes,
      vencido: diasRestantes !== null && diasRestantes < 0,
      vencendo: diasRestantes !== null && diasRestantes >= 0 && diasRestantes <= 30,
      atualizadoEm: v.atualizadoEm || null,
      chaveCifraOk: /^[0-9a-fA-F]{64}$/.test(process.env.CERT_ENCRYPTION_KEY || ""),
    });
  } catch (e) {
    console.error("Erro ao ler status do certificado:", e.message);
    res.status(500).json({ erro: "Erro ao consultar certificado" });
  }
});

// POST /fiscal/certificado/testar — confirma que dá para decifrar e abrir
app.post("/fiscal/certificado/testar", authMiddleware(["dono"]), async (req, res) => {
  try {
    const info = await carregarCertificado();
    res.json({
      ok: true,
      titular: info.titular,
      cnpj: info.cnpj,
      validoAte: info.validoAte,
      mensagem: "Certificado decifrado e aberto com sucesso.",
    });
  } catch (e) {
    res.status(400).json({ erro: e.message });
  }
});

// DELETE /fiscal/certificado
app.delete("/fiscal/certificado", authMiddleware(["dono"]), async (req, res) => {
  try {
    await ConfigDB.deleteOne({ chave: "certificado" });
    res.json({ ok: true });
  } catch (e) {
    console.error("Erro ao remover certificado:", e.message);
    res.status(500).json({ erro: "Erro ao remover certificado" });
  }
});

// ══════════════════════════════════════════════════════════════
// NFC-e — CONFIGURAÇÃO E EMISSÃO
// ══════════════════════════════════════════════════════════════
// A emissão é SOB DEMANDA: nada é enviado à SEFAZ sem alguém clicar.
// Os valores fiscais (NCM/CFOP/CSOSN) são definidos pelo contador.

const CONFIG_FISCAL_PADRAO = {
  ativo: false,
  ambiente: "homologacao",        // homologacao | producao
  provedor: "",                   // focusnfe | plugnotas | webmania | nfeio
  apiToken: "",                   // SEGREDO — nunca sai completo da API
  csc: "",                        // SEGREDO — Código de Segurança do Contribuinte
  cscId: "",                      // ID do CSC (ex.: "000001")
  serie: 1,
  cnpj: "", ie: "", razaoSocial: "", nomeFantasia: "",
  crt: "1",                       // 1 = Simples Nacional
  endereco: {
    logradouro: "", numero: "", complemento: "", bairro: "",
    municipio: "", codigoMunicipio: "", uf: "PR", cep: "",
  },
  // Aplicados a itens do cardápio sem configuração fiscal própria
  padroes: { ncm: "", cfop: "", csosn: "", origem: "0", unidade: "UN" },
  // Como o painel registra o pagamento x o que a NFC-e exige (confirmar com o contador)
  cartaoCodigo: "03",   // o painel so tem "cartao": 03 = credito, 04 = debito
  pixCodigo: "20",      // 20 = pix estatico (QR/chave fixa), 17 = dinamico (maquininha)
  pisCst: "49",         // Simples Nacional: PIS/COFINS vao no DAS
  cofinsCst: "49",
  // Responsável técnico pelo sistema (uso próprio = a própria empresa). A
  // SEFA-PR exige o grupo (SEFAZ 972 no 1º teste real). CSRT = SEGREDO,
  // gerado no UPD depois do cadastro de fornecedor de sistema.
  respTec: { contato: "", email: "", fone: "", idCSRT: "", csrt: "" },
};

// ── Numeração da NFC-e (emissão direta) ──────────────────────
// Sequencial por ambiente e série, reservada antes de montar a nota. Se a
// SEFAZ recusar sem gastar o número, ele volta; se gastou (duplicidade,
// denegada), fica. Documento: { chave: "nfce_numero_<amb>_<serie>", valor: { ultimo } }
const chaveNumeracao = (cfg) => `nfce_numero_${cfg.ambiente}_${Number(cfg.serie) || 1}`;
async function reservarNumero(cfg) {
  const doc = await ConfigDB.findOneAndUpdate(
    { chave: chaveNumeracao(cfg) }, { $inc: { "valor.ultimo": 1 } }, { upsert: true, new: true }
  ).lean();
  return Number(doc?.valor?.ultimo) || 1;
}
async function devolverNumero(cfg, numero) {
  try {
    await ConfigDB.updateOne({ chave: chaveNumeracao(cfg), "valor.ultimo": numero }, { $inc: { "valor.ultimo": -1 } });
  } catch (e) { console.error("Erro ao devolver numero da NFC-e:", e.message); }
}
async function proximoNumero(cfg) {
  try {
    const doc = await ConfigDB.findOne({ chave: chaveNumeracao(cfg) }).lean();
    return (Number(doc?.valor?.ultimo) || 0) + 1;
  } catch { return null; }
}
// Para continuar a sequência de outro sistema (último número + 1)
async function definirProximoNumero(cfg, proximo) {
  const n = parseInt(proximo, 10);
  if (!Number.isFinite(n) || n < 1 || n > 999999999) throw new Error("Próximo número inválido");
  await ConfigDB.updateOne({ chave: chaveNumeracao(cfg) }, { $set: { valor: { ultimo: n - 1 } } }, { upsert: true });
}

// Dados cadastrais do Império dos Espetos, do cartão CNPJ e da consulta de IE
// da Receita/PR (03/08/2026). O sistema é de uso próprio do restaurante, então
// já nascem preenchidos; o painel continua podendo alterar qualquer um.
const DADOS_EMPRESA = {
  cnpj: "46.672.345/0001-92",
  ie: "9124970463",
  razaoSocial: "IMPERIO DOS ESPETOS GRILL LTDA",
  nomeFantasia: "IMPERIO DOS ESPETOS GRILL",
  crt: "1",                       // Simples Nacional
  endereco: {
    logradouro: "Rua Governador Paulo Cruz Pimentel", numero: "279", complemento: "Sala A",
    bairro: "Cidade Alta", municipio: "Ibaiti", codigoMunicipio: "4109708", uf: "PR", cep: "84900-000",
  },
};

// Campo em branco no banco recebe o dado da empresa (a config salva antes
// de existir este cadastro guardou tudo como "")
function completarEmpresa(cfg) {
  const out = { ...cfg, endereco: { ...(cfg.endereco || {}) } };
  for (const k of ["cnpj", "ie", "razaoSocial", "nomeFantasia", "crt"]) if (!out[k]) out[k] = DADOS_EMPRESA[k];
  for (const k of Object.keys(DADOS_EMPRESA.endereco)) if (!out.endereco[k]) out.endereco[k] = DADOS_EMPRESA.endereco[k];
  return out;
}

async function getConfigFiscal() {
  try {
    const doc = await ConfigDB.findOne({ chave: "fiscal" }).lean();
    if (doc?.valor) return completarEmpresa({ ...CONFIG_FISCAL_PADRAO, ...doc.valor });
  } catch (e) { console.error("Erro ao ler config fiscal:", e.message); }
  return completarEmpresa({ ...CONFIG_FISCAL_PADRAO });
}

// Remove segredos antes de mandar para o painel. Mostra só os últimos 4
// caracteres para o usuário conferir que está preenchido.
function mascararSegredo(v) {
  if (!v) return "";
  return v.length <= 4 ? "****" : "****" + String(v).slice(-4);
}
function configFiscalSegura(cfg) {
  return {
    ...cfg,
    apiToken: mascararSegredo(cfg.apiToken),
    csc: mascararSegredo(cfg.csc),
    apiTokenPreenchido: !!cfg.apiToken,
    cscPreenchido: !!cfg.csc,
    respTec: { ...(cfg.respTec || {}), csrt: mascararSegredo(cfg.respTec?.csrt) },
    csrtPreenchido: !!cfg.respTec?.csrt,
  };
}

app.get("/config/fiscal", authMiddleware(["dono"]), async (req, res) => {
  const cfg = await getConfigFiscal();
  res.json({ ...configFiscalSegura(cfg), proximoNumero: await proximoNumero(cfg) });
});

app.put("/config/fiscal", authMiddleware(["dono"]), async (req, res) => {
  const atual = await getConfigFiscal();
  const b = req.body || {};
  const novo = { ...atual };

  const strFields = ["ambiente", "provedor", "cscId", "cnpj", "ie", "razaoSocial", "nomeFantasia", "crt"];
  for (const k of strFields) if (typeof b[k] === "string") novo[k] = b[k].trim();
  // O ID do CSC tem até 6 dígitos (padrão do QR Code). O 1º teste real foi
  // recusado (SEFAZ 225) porque o campo recebeu 46672345, o começo do CNPJ.
  if (typeof b.cscId === "string" && novo.cscId && !/^\d{1,6}$/.test(novo.cscId)) {
    return res.status(400).json({ erro: `ID do CSC inválido (${novo.cscId}): ele tem até 6 dígitos (ex.: 1 ou 000001) e fica na mesma linha do CSC no portal da Receita/PR. Não é o CNPJ.` });
  }

  if (["03", "04"].includes(b.cartaoCodigo)) novo.cartaoCodigo = b.cartaoCodigo;
  if (["17", "20"].includes(b.pixCodigo)) novo.pixCodigo = b.pixCodigo;
  const CSTS_PIS = ["01", "04", "06", "07", "08", "09", "49", "99"];
  if (CSTS_PIS.includes(b.pisCst)) novo.pisCst = b.pisCst;
  if (CSTS_PIS.includes(b.cofinsCst)) novo.cofinsCst = b.cofinsCst;

  if (b.ativo !== undefined) novo.ativo = b.ativo === true || b.ativo === "true";
  if (b.serie !== undefined) { const n = parseInt(b.serie); if (Number.isFinite(n) && n > 0) novo.serie = n; }
  if (!["homologacao", "producao"].includes(novo.ambiente)) novo.ambiente = "homologacao";

  // Segredos: só sobrescreve se veio valor novo de verdade (o painel reenvia
  // o formulário com o valor mascarado — isso evita apagar sem querer)
  if (typeof b.apiToken === "string" && b.apiToken && !b.apiToken.startsWith("****")) novo.apiToken = b.apiToken.trim();
  if (typeof b.csc === "string" && b.csc && !b.csc.startsWith("****")) novo.csc = b.csc.trim();

  if (b.endereco && typeof b.endereco === "object") {
    novo.endereco = { ...atual.endereco };
    for (const k of Object.keys(CONFIG_FISCAL_PADRAO.endereco)) {
      if (typeof b.endereco[k] === "string") novo.endereco[k] = b.endereco[k].trim();
    }
  }
  if (b.padroes && typeof b.padroes === "object") {
    novo.padroes = { ...atual.padroes };
    for (const k of Object.keys(CONFIG_FISCAL_PADRAO.padroes)) {
      if (typeof b.padroes[k] === "string") novo.padroes[k] = b.padroes[k].trim();
    }
  }
  if (b.respTec && typeof b.respTec === "object") {
    novo.respTec = { ...(atual.respTec || CONFIG_FISCAL_PADRAO.respTec) };
    for (const k of Object.keys(CONFIG_FISCAL_PADRAO.respTec)) {
      if (typeof b.respTec[k] !== "string") continue;
      // CSRT é segredo: o painel reenvia mascarado; só troca se veio valor novo
      if (k === "csrt" && (!b.respTec.csrt || b.respTec.csrt.startsWith("****"))) continue;
      novo.respTec[k] = b.respTec[k].trim();
    }
    if (novo.respTec.idCSRT && !/^\d{1,2}$/.test(novo.respTec.idCSRT)) {
      return res.status(400).json({ erro: `ID do CSRT inválido (${novo.respTec.idCSRT}): tem 1 ou 2 dígitos (ex.: 01).` });
    }
  }

  try {
    await ConfigDB.updateOne({ chave: "fiscal" }, { valor: novo }, { upsert: true });
    // Numeração: só mexe se o painel mandou um valor diferente do atual
    if (b.proximoNumero !== undefined && b.proximoNumero !== null && b.proximoNumero !== "") {
      const atualProx = await proximoNumero(novo);
      if (parseInt(b.proximoNumero, 10) !== atualProx) {
        try { await definirProximoNumero(novo, b.proximoNumero); }
        catch (e) { return res.status(400).json({ erro: e.message }); }
      }
    }
    res.json({ ...configFiscalSegura(novo), proximoNumero: await proximoNumero(novo) });
  } catch (e) {
    console.error("Erro ao salvar config fiscal:", e.message);
    res.status(500).json({ erro: "Erro ao salvar configuracao fiscal" });
  }
});

// Diz o que ainda falta configurar antes de conseguir emitir
async function pendenciasFiscais(cfg) {
  const faltando = [];
  if (!cfg.provedor) faltando.push("forma de emissão (SEFA-PR direto ou provedor)");
  if (cfg.provedor && cfg.provedor !== "sefapr" && !cfg.apiToken) faltando.push("token da API");
  if (!cfg.cnpj) faltando.push("CNPJ");
  if (cfg.provedor === "sefapr") {
    // Emissão direta: quem assina é o certificado da empresa, guardado aqui
    let temCert = false;
    try { const doc = await ConfigDB.findOne({ chave: "certificado" }).lean(); temCert = !!doc?.valor?.pfx; } catch {}
    if (!temCert) faltando.push("certificado A1 (envie o .pfx em Certificado)");
    // A SEFA-PR recusa sem o grupo do responsável técnico (SEFAZ 972)
    const rt = cfg.respTec || {};
    if (!rt.email || String(rt.fone || "").replace(/\D/g, "").length < 6) faltando.push("responsável técnico (e-mail e telefone de contato)");
  }
  // Na Focus NFe, certificado, CSC, IE e endereco ficam no cadastro da empresa
  // la no painel deles; aqui nao sao usados.
  if (cfg.provedor !== "focusnfe") {
    if (!cfg.csc) faltando.push("CSC");
    if (!cfg.cscId) faltando.push("ID do CSC");
    else if (!/^\d{1,6}$/.test(String(cfg.cscId).trim())) faltando.push(`ID do CSC válido (até 6 dígitos; está ${cfg.cscId})`);
    if (!cfg.ie) faltando.push("Inscricao Estadual");
    if (!cfg.razaoSocial) faltando.push("razao social");
    if (!cfg.endereco?.codigoMunicipio) faltando.push("codigo IBGE do municipio");
  }
  if (!cfg.padroes?.ncm) faltando.push("NCM padrao");
  if (!cfg.padroes?.cfop) faltando.push("CFOP padrao");
  if (!cfg.padroes?.csosn) faltando.push("CSOSN padrao");
  return faltando;
}

app.get("/config/fiscal/status", authMiddleware(["dono"]), async (req, res) => {
  const cfg = await getConfigFiscal();
  const faltando = await pendenciasFiscais(cfg);
  res.json({
    ativo: cfg.ativo,
    ambiente: cfg.ambiente,
    provedor: cfg.provedor,
    pronto: cfg.ativo && faltando.length === 0,
    faltando,
  });
});

// Monta os itens com os dados fiscais.
// Item sem configuração própria herda o padrão da config fiscal.
function montarItensFiscais(itens, cfg) {
  return (itens || []).map((it, idx) => {
    // Casa por id primeiro: o nome do item muda quando tem variação
    // ("Lanche Imperial (Picanha)") e deixaria de bater com o cardápio.
    const doCardapio = CARDAPIO.find(c => it.id !== undefined && c.id === it.id)
      || CARDAPIO.find(c => c.nome?.toLowerCase() === String(it.nomeBase || it.nome).toLowerCase());
    const f = doCardapio?.fiscal || {};
    const qtd = Number(it.qty) || 1;
    const preco = Number(it.preco) || 0;
    return {
      numero: idx + 1,
      codigo: doCardapio?.id ?? it.id ?? idx + 1,
      nome: it.nome,
      quantidade: qtd,
      valorUnitario: parseFloat(preco.toFixed(2)),
      valorTotal: parseFloat((qtd * preco).toFixed(2)),
      ncm:     f.ncm     || cfg.padroes.ncm,
      cfop:    f.cfop    || cfg.padroes.cfop,
      csosn:   f.csosn   || cfg.padroes.csosn,
      cest:    f.cest    || "",
      origem:  f.origem  || cfg.padroes.origem,
      unidade: f.unidade || cfg.padroes.unidade,
    };
  });
}

// Taxa de entrega não é mercadoria: na nota vai como "outras despesas"
// (contadora, 27/11/2026), não como produto. No salão ela entra na comanda
// como o item TAXA, da categoria ENTREGA do cardápio.
function ehTaxaDeEntrega(it) {
  const doCardapio = CARDAPIO.find(c => it?.id !== undefined && c.id === it.id);
  const categoria = String(doCardapio?.categoria || it?.categoria || "").trim().toUpperCase();
  return categoria === "ENTREGA" || /^taxa\b/i.test(String(it?.nomeBase || it?.nome || "").trim());
}

// Separa os produtos da taxa de entrega. No delivery a taxa não é item: está
// no total do pedido (subtotal + taxa - desconto).
function separarTaxaDeEntrega(itens, pedido = null) {
  const lista = Array.isArray(itens) ? itens : [];
  const valorItem = (it) => (Number(it.qty) || 1) * (Number(it.preco) || 0);
  const produtos = lista.filter(it => !ehTaxaDeEntrega(it));
  let taxa = lista.filter(ehTaxaDeEntrega).reduce((s, it) => s + valorItem(it), 0);
  if (pedido) {
    const subtotal = Number(pedido.subtotal) > 0 ? Number(pedido.subtotal) : lista.reduce((s, it) => s + valorItem(it), 0);
    taxa += Math.max(0, (Number(pedido.total) || 0) - subtotal + (Number(pedido.desconto) || 0));
  }
  return { produtos, outrasDespesas: parseFloat(taxa.toFixed(2)) };
}

// Confere se todo item tem o mínimo fiscal antes de tentar emitir
function validarItensFiscais(itensFiscais) {
  const erros = [];
  for (const it of itensFiscais) {
    if (!it.ncm)   erros.push(it.nome + ": sem NCM");
    if (!it.cfop)  erros.push(it.nome + ": sem CFOP");
    if (!it.csosn) erros.push(it.nome + ": sem CSOSN");
    // CSOSN 500/60x = ICMS ja retido por ST. A SEFAZ rejeita esses itens sem CEST.
    if (/^(500|60\d)$/.test(it.csosn) && !it.cest) erros.push(it.nome + ": CSOSN " + it.csosn + " (substituicao tributaria) exige CEST");
  }
  return erros;
}

// ── SUGESTÃO DE CLASSIFICAÇÃO FISCAL ─────────────────────────
// Sugere NCM/CFOP/CSOSN/CEST para item NOVO do cardápio, ainda sem código.
// Item que já tem código fica como está: o cadastro é a referência, e foi
// conferido pela contadora (27/11/2026) e pela pesquisa no RICMS/PR (01/12/2026).
// As regras abaixo reproduzem esse cadastro; o teste
// scripts/fiscal-sugestoes.test.mjs confere item por item.
//
//   • O que a casa PRODUZ (espetos, porções, doces, refeições)
//     → CFOP 5101 + CSOSN 102, sem CEST.
//   • O que a casa REVENDE sem substituição tributária no PR (água, balas,
//     chiclete, pão de mel) → CFOP 5102 + CSOSN 102, sem CEST.
//   • O que a casa REVENDE com ICMS já retido por ST (cerveja, refrigerante,
//     energético, suco néctar, ice, trufa) → CFOP 5405 + CSOSN 500 + CEST.
//
// Isso é uma SUGESTÃO. Quem assina a responsabilidade é o contador.

const CONFIANCA = { ALTA: "alta", MEDIA: "media", BAIXA: "baixa" };

// Produção própria: nada de ST, nada de CEST.
const PROPRIA = { cfop: "5101", csosn: "102", cest: "", origem: "0", unidade: "UN" };
// Revenda sem substituição tributária.
const REVENDA = { cfop: "5102", csosn: "102", cest: "", origem: "0", unidade: "UN" };
// Revenda com ICMS já retido lá atrás (substituição tributária).
const REVENDA_ST = { cfop: "5405", csosn: "500", origem: "0", unidade: "UN" };

// A primeira regra que casar vence — ordem importa.
// "Heineken Zero" precisa vir antes de "Heineken", "lata" antes do genérico.
const REGRAS_FISCAIS = [
  // ── BEBIDA "ICE" (revenda com ST) ──
  // Fica na aba Cervejas por praticidade, mas não é cerveja.
  {
    quando: (n, c) => c === "cervejas" && /\bice\b|smirnoff|vodka/.test(n),
    fiscal: { ...REVENDA_ST, ncm: "22089000", cest: "0200300" },
    confianca: CONFIANCA.ALTA,
    nota: "Bebida ice não é cerveja: NCM 2208.90.00 e CEST 02.003.00 (contadora, 27/11/2026).",
  },

  // ── CERVEJAS E CHOPP (revenda com ST) ──
  {
    quando: (n, c) => c === "cervejas" && /(zero|sem alcool)/.test(n) && /lata/.test(n),
    fiscal: { ...REVENDA_ST, ncm: "22029100", cest: "0302203" },
    confianca: CONFIANCA.ALTA,
    nota: "Cerveja sem álcool em lata: NCM 2202.91.00, CEST 03.022.03 (contadora, 27/11/2026).",
  },
  {
    quando: (n, c) => c === "cervejas" && /(zero|sem alcool)/.test(n),
    fiscal: { ...REVENDA_ST, ncm: "22029100", cest: "0302201" },
    confianca: CONFIANCA.ALTA,
    nota: "Cerveja sem álcool long neck: NCM 2202.91.00, CEST 03.022.01 (contadora, 27/11/2026).",
  },
  {
    quando: (n, c) => c === "cervejas" && /(chopp?|chope).*vinho|vinho.*(chopp?|chope)/.test(n),
    fiscal: { ...REVENDA_ST, ncm: "22030000", cest: "0302300" },
    confianca: CONFIANCA.MEDIA,
    nota: "Como o Chopp Vinho cadastrado (CEST 03.023.00). Se levar vinho de verdade na mistura, sai da classificação de chope.",
  },
  {
    quando: (n, c) => c === "cervejas" && /chopp?|chope/.test(n),
    fiscal: { ...REVENDA_ST, ncm: "22030000", cest: "0302104" },
    confianca: CONFIANCA.MEDIA,
    nota: "Como o Chopp Pilsen cadastrado (CEST 03.021.04). O Chopp Vinho está com 03.023.00: confirmar com a contadora qual dos dois vale para chope.",
  },
  {
    quando: (n, c) => c === "cervejas" && (/lata/.test(n) || (/antarctica/.test(n) && !/long neck|garrafa/.test(n))),
    fiscal: { ...REVENDA_ST, ncm: "22030000", cest: "0302103" },
    confianca: CONFIANCA.ALTA,
    nota: "CEST 03.021.03 = cerveja em lata. A Antarctica da casa é a de lata.",
  },
  {
    quando: (n, c) => c === "cervejas",
    fiscal: { ...REVENDA_ST, ncm: "22030000", cest: "0302101" },
    confianca: CONFIANCA.ALTA,
    nota: "CEST 03.021.01, o mesmo das long neck cadastradas (Sol, Heineken, Michelob).",
  },

  // ── REFRIGERANTES (revenda com ST) ──
  // Zero também fica em 2202.10.00 (leva adoçante), como no cadastro.
  {
    quando: (n, c) => c === "refrigerantes" && /lata/.test(n),
    fiscal: { ...REVENDA_ST, ncm: "22021000", cest: "0301002" },
    confianca: CONFIANCA.ALTA,
    nota: "CEST 03.010.02 = refrigerante em lata.",
  },
  {
    quando: (n, c) => c === "refrigerantes",
    fiscal: { ...REVENDA_ST, ncm: "22021000", cest: "0301001" },
    confianca: CONFIANCA.ALTA,
    nota: "CEST 03.010.01 = refrigerante em garrafa (PET de 600ml, 1L e 2L, e o 1L de vidro, como no cadastro).",
  },

  // ── ENERGÉTICO (revenda com ST) ──
  {
    quando: (n, c) => c === "energetico" || /monster|red bull|energetic/.test(n),
    fiscal: { ...REVENDA_ST, ncm: "22029900", cest: "0301300" },
    confianca: CONFIANCA.ALTA,
    nota: "CEST 03.013.00 = bebida energética.",
  },

  // ── ÁGUA (revenda SEM ST) ──
  {
    quando: (n, c) => c === "agua" || /^agua /.test(n),
    fiscal: { ...REVENDA, ncm: "22011000" },
    confianca: CONFIANCA.MEDIA,
    nota: "Água mineral saiu da substituição tributária no PR em 05/2020: revenda sem ST, sem CEST (pesquisa de 01/12/2026; falta a contadora confirmar).",
  },

  // ── SUCO PRONTO (revenda com ST) ──
  {
    quando: (n, c) => c === "suco" || /suco/.test(n),
    fiscal: { ...REVENDA_ST, ncm: "22029900", cest: "1711200" },
    confianca: CONFIANCA.ALTA,
    nota: "Suco pronto, comprado (néctar ou bebida de fruta): ST com CEST 17.112.00. Suco integral (100% fruta, NCM 2009) não tem ST desde 02/2025, e suco batido na casa é produção própria (5101).",
  },

  // ── ESPETOS: o NCM segue a carne ──
  // Tulipa e coração vêm antes de "frango", que também está no nome.
  {
    quando: (n) => /tulipa/.test(n),
    fiscal: { ...PROPRIA, ncm: "02071413" },
    confianca: CONFIANCA.MEDIA,
    nota: "Como a Tulipa cadastrada: NCM 0207.14.13 (pedaço de frango).",
  },
  {
    quando: (n) => /coracao|coracaozinho/.test(n),
    fiscal: { ...PROPRIA, ncm: "02071433" },
    confianca: CONFIANCA.MEDIA,
    nota: "Como o Coraçãozinho cadastrado: NCM 0207.14.33 (miúdo de frango).",
  },
  {
    quando: (n) => /alcatra|picanha|mignon|maminha|contra ?file|fraldinha/.test(n),
    fiscal: { ...PROPRIA, ncm: "16025000" },
    confianca: CONFIANCA.ALTA,
    nota: "1602.50.00 = preparações de carne bovina.",
  },
  {
    quando: (n) => /frango|galinha|sambiquira/.test(n),
    fiscal: { ...PROPRIA, ncm: "16023290" },
    confianca: CONFIANCA.ALTA,
    nota: "1602.32.90 = preparações de galos/galinhas, cozidas.",
  },
  {
    quando: (n) => /linguica|calabresa|salsicha/.test(n),
    fiscal: { ...PROPRIA, ncm: "16010000" },
    confianca: CONFIANCA.ALTA,
    nota: "1601.00.00 = enchidos (linguiças).",
  },
  {
    quando: (n) => /panceta|suin|porco|bacon|pernil|lombo/.test(n),
    fiscal: { ...PROPRIA, ncm: "16024900" },
    confianca: CONFIANCA.ALTA,
    nota: "1602.49.00 = preparações de carne suína.",
  },
  {
    quando: (n) => /cordeiro|carneiro|ovino/.test(n),
    fiscal: { ...PROPRIA, ncm: "16029000" },
    confianca: CONFIANCA.MEDIA,
    nota: "1602.90.00 = outras preparações de carne (ovinos entram aqui).",
  },
  {
    quando: (n) => /kafta|kibe|churrasco grego/.test(n),
    fiscal: { ...PROPRIA, ncm: "16025000" },
    confianca: CONFIANCA.MEDIA,
    nota: "Base bovina, como a Kafta cadastrada. Se for mistura de carnes, o contador pode preferir 1602.90.00.",
  },
  // ── PÃES: antes do queijo ("Pão de alho com queijo" é pão) ──
  // "Pão de mel" vem antes de "pão", que é o pão de alho feito na casa.
  {
    quando: (n) => /pao de mel/.test(n),
    fiscal: { ...REVENDA, ncm: "19052090" },
    confianca: CONFIANCA.MEDIA,
    nota: "Pão de mel comprado pronto: NCM 1905.20.90 (pão de especiarias), sem ST desde 2019 (pesquisa de 01/12/2026; falta a contadora confirmar).",
  },
  {
    quando: (n) => /pao de alho|pao/.test(n),
    fiscal: { ...PROPRIA, ncm: "19059090" },
    confianca: CONFIANCA.ALTA,
    nota: "1905.90.90 = outros produtos de padaria.",
  },
  {
    quando: (n, c) => c === "doces" && /queijo/.test(n) && !/romeu/.test(n),
    fiscal: { ...PROPRIA, ncm: "04069030" },
    confianca: CONFIANCA.MEDIA,
    nota: "Como o Queijo com doce de leite cadastrado: NCM 0406.90.30.",
  },
  {
    quando: (n, c) => /queijo/.test(n) && !/romeu/.test(n) && c !== "doces",
    fiscal: { ...PROPRIA, ncm: "04061010" },
    confianca: CONFIANCA.MEDIA,
    nota: "0406.10.10 = queijo fresco (coalho).",
  },

  // ── PORÇÕES (produção própria) ──
  {
    quando: (n) => /arroz/.test(n),
    fiscal: { ...PROPRIA, ncm: "10063021" },
    confianca: CONFIANCA.MEDIA,
    nota: "Como a Porção de arroz cadastrada: NCM 1006.30.21.",
  },
  {
    quando: (n) => /feijao/.test(n),
    fiscal: { ...PROPRIA, ncm: "20055100" },
    confianca: CONFIANCA.MEDIA,
    nota: "Como a Porção de feijão cadastrada: NCM 2005.51.00.",
  },
  {
    quando: (n) => /mandioca|aipim|macaxeira/.test(n),
    fiscal: { ...PROPRIA, ncm: "07108000" },
    confianca: CONFIANCA.MEDIA,
    nota: "Como a Mandioca cadastrada: NCM 0710.80.00.",
  },

  // ── GULOSEIMAS (revenda, compradas prontas) ──
  {
    quando: (n, c) => /trufa|bombom/.test(n) || (c === "guloseimas" && /chocolate/.test(n)),
    fiscal: { ...REVENDA_ST, ncm: "18069000", cest: "1700900" },
    confianca: CONFIANCA.MEDIA,
    nota: "Trufa/bombom com cacau, comprado pronto: ST com CEST 17.009.00 (pesquisa de 01/12/2026; falta a contadora confirmar).",
  },
  {
    quando: (n) => /trident|chiclete|goma de mascar/.test(n),
    fiscal: { ...REVENDA, ncm: "21069050" },
    confianca: CONFIANCA.MEDIA,
    nota: "Goma de mascar sem açúcar: NCM 2106.90.50, sem ST. Chiclete com açúcar seria 1704.10.00.",
  },
  {
    quando: (n) => /halls|mentos|\bbala\b|drops|pastilha/.test(n),
    fiscal: { ...REVENDA, ncm: "17049020" },
    confianca: CONFIANCA.MEDIA,
    nota: "Bala sem cacau: NCM 1704.90.20, sem ST (pesquisa de 01/12/2026; falta a contadora confirmar).",
  },

  // ── COBERTURA POR CATEGORIA (doces, acompanhamentos, o que sobrar) ──
  {
    quando: (n, c) => c === "refeicoes" || /jantinha|lanche|prato feito|refeicao/.test(n),
    fiscal: { ...PROPRIA, ncm: "21069090" },
    confianca: CONFIANCA.MEDIA,
    nota: "Refeição montada na casa: produção própria (CFOP 5101), NCM 2106.90.90 de preparação alimentícia.",
  },
  {
    quando: (n, c) => ["doces", "acompanhamentos", "tradicionais", "especiais", "churrasco grego"].includes(c),
    fiscal: { ...PROPRIA, ncm: "21069090" },
    confianca: CONFIANCA.BAIXA,
    nota: "2106.90.90 = preparações alimentícias não especificadas. É o 'guarda-chuva' de item preparado na casa que não se encaixa em código específico.",
  },
];

// Fallback: qualquer coisa nova cai como produção própria genérica.
const SUGESTAO_PADRAO = {
  fiscal: { ...PROPRIA, ncm: "21069090" },
  confianca: CONFIANCA.BAIXA,
  nota: "Sem regra específica — tratei como item preparado na casa.",
};

// Padrões da config: valem para item de cardápio sem fiscal próprio.
const SUGESTAO_PADROES_CONFIG = { ncm: "21069090", cfop: "5101", csosn: "102", origem: "0", unidade: "UN" };

// A taxa de entrega não é produto: vai na nota como "outras despesas" e não
// precisa (nem deve ter) código fiscal.
const NOTA_TAXA = "Taxa de entrega: não é produto, vai na nota como \"outras despesas\". Não precisa de código.";

function sugerirFiscal(item) {
  if (ehTaxaDeEntrega(item)) return { fiscal: null, taxa: true, confianca: CONFIANCA.ALTA, nota: NOTA_TAXA };
  const nome = normalizarTexto(item?.nome);
  const categoria = normalizarTexto(item?.categoria);
  for (const r of REGRAS_FISCAIS) {
    if (r.quando(nome, categoria)) return { fiscal: { ...r.fiscal }, confianca: r.confianca, nota: r.nota };
  }
  return { fiscal: { ...SUGESTAO_PADRAO.fiscal }, confianca: SUGESTAO_PADRAO.confianca, nota: SUGESTAO_PADRAO.nota };
}
// fim sugerirFiscal

// Formata só para leitura humana (o XML da NFC-e vai sem pontos)
const soDigitos = (v) => String(v || "").replace(/\D/g, "");
function pontuarNCM(v) { const d = soDigitos(v); return d.length === 8 ? d.slice(0, 4) + "." + d.slice(4, 6) + "." + d.slice(6) : v || ""; }
function pontuarCEST(v) { const d = soDigitos(v); return d.length === 7 ? d.slice(0, 2) + "." + d.slice(2, 5) + "." + d.slice(5) : v || ""; }

function temFiscalPreenchido(f) {
  return !!(f && f.ncm && f.cfop && f.csosn);
}

// O cadastro bate com a regra? (compara só os dígitos: há NCM gravado com pontos)
function fiscalIgual(a, b) {
  if (!a || !b) return false;
  return soDigitos(a.ncm) === soDigitos(b.ncm) && String(a.cfop || "") === String(b.cfop || "")
    && String(a.csosn || "") === String(b.csosn || "") && soDigitos(a.cest) === soDigitos(b.cest);
}

// GET /fiscal/sugestoes — o que vai na nota de cada item, e a sugestão para
// os que ainda não têm código
app.get("/fiscal/sugestoes", authMiddleware(["dono"]), async (req, res) => {
  const itens = CARDAPIO.map(item => {
    const s = sugerirFiscal(item);
    const atual = item.fiscal || {};
    const jaPreenchido = temFiscalPreenchido(atual);
    return {
      id: item.id,
      nome: item.nome,
      categoria: item.categoria,
      ativo: item.ativo !== false,
      taxa: !!s.taxa,
      jaPreenchido,
      atual: {
        ncm: atual.ncm || "", cfop: atual.cfop || "", csosn: atual.csosn || "",
        cest: atual.cest || "", origem: atual.origem || "0", unidade: atual.unidade || "UN",
      },
      atualLegivel: { ncm: pontuarNCM(atual.ncm), cest: pontuarCEST(atual.cest) },
      // Painel antigo lê sugerido/sugeridoLegivel sem checar: nunca manda null
      sugerido: s.fiscal || {},
      sugeridoLegivel: { ncm: pontuarNCM(s.fiscal?.ncm), cest: pontuarCEST(s.fiscal?.cest) },
      regraDiferente: !s.taxa && jaPreenchido && !fiscalIgual(atual, s.fiscal),
      confianca: s.confianca,
      nota: s.nota,
    };
  });
  const produtos = itens.filter(i => !i.taxa);

  res.json({
    itens,
    padroesSugeridos: SUGESTAO_PADROES_CONFIG,
    resumo: {
      total: produtos.length,
      preenchidos: produtos.filter(i => i.jaPreenchido).length,
      vazios: produtos.filter(i => !i.jaPreenchido).length,
      revisar: produtos.filter(i => i.confianca !== CONFIANCA.ALTA).length,
    },
    aviso: "Os codigos cadastrados sao os que vao na nota. A sugestao automatica so preenche item que ainda nao tem codigo.",
  });
});

// POST /fiscal/sugestoes/aplicar { ids?, aplicarPadroes? }
// Só preenche item SEM código. O antigo "Refazer todos" (sobrescrever) apagava
// os códigos conferidos pela contadora e foi desativado.
app.post("/fiscal/sugestoes/aplicar", authMiddleware(["dono"]), async (req, res) => {
  const { sobrescrever = false, ids = null, aplicarPadroes = true } = req.body || {};
  if (sobrescrever) {
    return res.status(400).json({ erro: "\"Refazer todos\" foi desativado: ele apagava os codigos conferidos pela contadora. Para mudar um item, use Cardapio -> editar item -> dados fiscais." });
  }
  const filtroIds = Array.isArray(ids) && ids.length ? new Set(ids.map(Number)) : null;

  const aplicados = [];
  const ignorados = [];
  const operacoes = [];

  for (const item of CARDAPIO) {
    if (filtroIds && !filtroIds.has(item.id)) continue;
    const s = sugerirFiscal(item);
    if (s.taxa || temFiscalPreenchido(item.fiscal)) { ignorados.push(item.nome); continue; }

    const fiscal = s.fiscal;
    item.fiscal = { ...fiscal };
    operacoes.push({ updateOne: { filter: { id: item.id }, update: { $set: { fiscal } } } });
    aplicados.push(item.nome);
  }

  // Uma ida so ao banco: 47 updateOne em sequencia travam por minutos se o Mongo cai
  if (operacoes.length) {
    try {
      await CardapioDB.bulkWrite(operacoes, { ordered: false });
    } catch (e) {
      console.error("Erro ao gravar sugestoes fiscais no banco:", e.message);
      return res.status(500).json({ erro: "Classificacao aplicada em memoria, mas nao foi salva no banco: " + e.message });
    }
  }

  // Preenche tambem os padroes da config, so se ainda estiverem vazios
  let padroesAplicados = false;
  if (aplicarPadroes) {
    try {
      const cfg = await getConfigFiscal();
      if (!cfg.padroes?.ncm || !cfg.padroes?.cfop || !cfg.padroes?.csosn) {
        const novo = { ...cfg, padroes: { ...SUGESTAO_PADROES_CONFIG } };
        await ConfigDB.updateOne({ chave: "fiscal" }, { valor: novo }, { upsert: true });
        padroesAplicados = true;
      }
    } catch (e) { console.error("Erro ao aplicar padroes fiscais:", e.message); }
  }

  res.json({ ok: true, aplicados: aplicados.length, ignorados: ignorados.length, nomes: aplicados, padroesAplicados });
});

// ── EMISSÃO ──────────────────────────────────────────────────
// A comunicação com a SEFAZ é feita por um provedor (API fiscal), que cuida
// de XML, assinatura, transmissão e contingência.
// O adaptador concreto é implementado quando o provedor for escolhido —
// endpoint, headers e formato do payload saem da documentação de cada um.
async function emitirNoProvedor(cfg, { nota, itens, pagamentos, entrega, outrasDespesas = 0 }) {
  switch (cfg.provedor) {
    case "sefapr":
      // A emissão direta não monta o vOutro. Ela só voltaria a ser usada com um
      // CNPJ fornecedor; até lá, recusa em vez de mandar a taxa errada.
      if (outrasDespesas > 0) throw new sefapr.ErroFiscal("Taxa de entrega (outras despesas) ainda não existe na emissão direta pela SEFA-PR. Use a Focus NFe.", { definitivo: true });
      return emitirDiretoSefaPr(cfg, { nota, itens, pagamentos, entrega });
    case "focusnfe": {
      const nfce = focus.montarNfce({
        cfg, itens, valorNota: nota.valorTotal, pagamentos,
        cpf: nota.cpfCliente, nome: nota.nomeCliente, entrega, outrasDespesas,
      });
      return focus.emitir(cfg, nota.refExterna, nfce);
    }
    case "plugnotas":
    case "webmania":
    case "nfeio":
      throw new Error(
        "Provedor \"" + cfg.provedor + "\" ainda nao implementado. " +
        "Falta plugar a chamada HTTP da API (endpoint, headers e formato do payload)."
      );
    default:
      throw new Error("Nenhum provedor de NFC-e configurado.");
  }
}

// ── Emissão direta na SEFA-PR ─────────────────────────────────
// Certificado e CSC ficam no nosso banco (cifrados); o módulo fiscal/sefapr.js
// monta, assina e transmite. O número é reservado aqui e devolvido se a
// SEFAZ recusar sem gastá-lo.
async function certificadoParaSefaPr(cfg) {
  let cert;
  try { cert = await carregarCertificado(); }
  catch (e) { throw new sefapr.ErroFiscal("Certificado A1: " + e.message, { definitivo: true }); }
  const cnpjCfg = String(cfg.cnpj || "").replace(/\D/g, "");
  if (cert.cnpj && cnpjCfg && cert.cnpj !== cnpjCfg) {
    throw new sefapr.ErroFiscal(`O certificado é do CNPJ ${cert.cnpj}, diferente do CNPJ configurado (${cnpjCfg})`, { definitivo: true });
  }
  if (cert.validoAte && new Date(cert.validoAte) < new Date()) {
    throw new sefapr.ErroFiscal("O certificado A1 venceu em " + new Date(cert.validoAte).toLocaleDateString("pt-BR") + ". Renove com a certificadora.", { definitivo: true });
  }
  return cert;
}

function completarDadosSefaPr(cfg, nota, dados) {
  return {
    ...dados,
    xmlUrl: `/notas/${nota._id}/xml`,
    danfeUrl: null,
    qrCode: dados.qrCode || nota.qrCode || null,
    urlConsulta: sefapr.ambiente(cfg.ambiente).consulta,
  };
}

async function emitirDiretoSefaPr(cfg, { nota, itens, pagamentos, entrega }) {
  const cert = await certificadoParaSefaPr(cfg);
  const serie = Number(cfg.serie) || 1;
  const numero = await reservarNumero(cfg);
  try {
    const montada = sefapr.montarNfce({
      cfg, itens, valorNota: nota.valorTotal, pagamentos, cpf: nota.cpfCliente, nome: nota.nomeCliente, entrega,
      numero, serie, cert, csc: cfg.csc, cscId: cfg.cscId,
    });
    // Guarda a nota assinada ANTES de transmitir: se a rede cair, a consulta
    // pela chave ainda consegue montar o XML completo depois.
    await NotaFiscalDB.findByIdAndUpdate(nota._id, {
      numero, serie, chave: montada.chave, cNF: montada.cNF, xml: montada.xml, qrCode: montada.qrCode, refExterna: montada.chave,
    });
    const r = await sefapr.emitir({ ambiente: cfg.ambiente, cert }, montada);
    return completarDadosSefaPr(cfg, nota, { ...r, qrCode: montada.qrCode });
  } catch (e) {
    if (!e.incerto && !e.numeroConsumido) await devolverNumero(cfg, numero);
    throw e;
  }
}

async function cancelarNoProvedor(cfg, nota, motivo) {
  if (cfg.provedor === "sefapr") {
    const cert = await certificadoParaSefaPr(cfg);
    return sefapr.cancelar({ ambiente: cfg.ambiente, cert }, { chave: nota.chave, protocolo: nota.protocolo, cnpj: cfg.cnpj, justificativa: motivo });
  }
  if (cfg.provedor === "focusnfe") return focus.cancelar(cfg, nota.refExterna, motivo);
  throw new Error("Cancelamento nao implementado para o provedor \"" + cfg.provedor + "\".");
}

async function consultarNoProvedor(cfg, nota) {
  if (cfg.provedor === "sefapr") {
    const cert = await certificadoParaSefaPr(cfg);
    const xmlNFe = nota.xml ? (sefapr.bloco(nota.xml, "NFe") || "") : "";
    const c = await sefapr.consultar({ ambiente: cfg.ambiente, cert }, nota.chave, xmlNFe);
    if (c.situacao === "autorizada") c.dados = completarDadosSefaPr(cfg, nota, c.dados);
    return c;
  }
  if (cfg.provedor === "focusnfe") return focus.consultar(cfg, nota.refExterna);
  throw new Error("Consulta nao implementada para o provedor \"" + cfg.provedor + "\".");
}

// Grava o resultado da SEFAZ na nota e no cache da venda
async function registrarAutorizada(nota, r) {
  const quando = r.dataAutorizacao ? new Date(r.dataAutorizacao) : new Date();
  await NotaFiscalDB.findByIdAndUpdate(nota._id, {
    status: "autorizada", mensagemErro: "",
    numero: r.numero, serie: r.serie, chave: r.chave, protocolo: r.protocolo,
    xmlUrl: r.xmlUrl, danfeUrl: r.danfeUrl, qrCode: r.qrCode,
    urlConsulta: r.urlConsulta || null, statusSefaz: r.statusSefaz || "100",
    dataAutorizacao: isNaN(quando) ? new Date() : quando,
    ...(r.xml ? { xml: r.xml } : {}),
    ...(r.prazoCancelamentoMin ? { prazoCancelamentoMin: r.prazoCancelamentoMin } : {}),
  });
  if (nota.vendaId) await VendaSalaoDB.findByIdAndUpdate(nota.vendaId, { notaFiscalId: nota._id, notaFiscalStatus: "autorizada" });
}

// Emite UMA nota. Devolve { http, corpo } em vez de escrever na resposta,
// porque a rota de lote precisa chamar isso N vezes e juntar os resultados.
async function emitirUmaNota({ vendaId, pedidoId, cpfCliente, cfg, usuario }) {
  let origem, itens, valorTotal, nomeCliente = "";
  try {
    if (vendaId) {
      origem = await VendaSalaoDB.findById(vendaId).lean();
      if (!origem) return { http: 404, corpo: { erro: "Venda nao encontrada" } };
      if (origem.notaFiscalStatus === "autorizada") return { http: 409, corpo: { erro: "Essa venda ja tem nota autorizada" } };
      // Resultado em duvida: emitir de novo poderia gerar duas notas da mesma venda
      if (origem.notaFiscalStatus === "processando") return { http: 409, corpo: { erro: "Ha uma nota desta venda em processamento. Use \"Consultar\" antes de emitir de novo.", notaId: origem.notaFiscalId } };
      // Cortesia parcial vai na nota como desconto (o adaptador acha pela
      // diferenca entre os itens e o total). Comanda toda em cortesia nao
      // tem valor nem pagamento: nao ha nota a emitir.
      if (!(Number(origem.total) > 0)) return { http: 400, corpo: { erro: "Comanda toda em cortesia: não teve cobrança, então não tem nota." } };
      itens = origem.itens; valorTotal = origem.total; nomeCliente = origem.cliente || "";
    } else {
      origem = await PedidoDB.findOne({ id: String(pedidoId) }).lean();
      if (!origem) return { http: 404, corpo: { erro: "Pedido nao encontrado" } };
      itens = origem.itens; valorTotal = origem.total; nomeCliente = origem.cliente || "";
    }
  } catch (e) {
    console.error("Erro ao carregar origem da nota:", e.message);
    return { http: 500, corpo: { erro: "Erro ao carregar a venda" } };
  }

  // A taxa de entrega sai dos produtos e vai em "outras despesas". O desconto
  // da comanda o adaptador acha pela diferenca: produtos + taxa - valor da venda.
  const { produtos, outrasDespesas } = separarTaxaDeEntrega(itens, vendaId ? null : origem);
  if (!produtos.length) {
    return { http: 400, corpo: { erro: "A venda so tem a taxa de entrega. A nota precisa de pelo menos um produto." } };
  }
  const itensFiscais = montarItensFiscais(produtos, cfg);
  const errosItens = validarItensFiscais(itensFiscais);
  if (errosItens.length) {
    return { http: 400, corpo: { erro: "Itens sem dados fiscais. Preencha no cardapio ou defina um padrao.", detalhes: errosItens } };
  }

  const cpfLimpo = String(cpfCliente || "").replace(/\D/g, "");
  if (cpfLimpo && cpfLimpo.length !== 11) return { http: 400, corpo: { erro: "CPF invalido" } };

  // Registra a nota como "processando" ANTES de chamar o provedor.
  // Se a chamada cair no meio, fica o rastro em vez de sumir.
  // Pagamentos como a NFC-e precisa (sem gorjeta; o adaptador ajusta)
  let pagamentos = vendaId
    ? (Array.isArray(origem.pagamentos) && origem.pagamentos.length ? origem.pagamentos : [{ tipo: origem.pagamento, valor: origem.total }])
    : (origem.pagamento ? [{ tipo: origem.pagamento, cartao: origem.cartao || "", valor: origem.total }] : []);
  if (vendaId && Number(origem.dinheiroDevolvido) > 0) pagamentos = tirarDevolvido(pagamentos, Number(origem.dinheiroDevolvido));
  if (!pagamentos.length) {
    return { http: 400, corpo: { erro: "Marque a forma de pagamento do pedido antes de emitir a nota." } };
  }

  let nota;
  const notaId = new mongoose.Types.ObjectId();
  try {
    nota = await NotaFiscalDB.create({
      _id: notaId,
      vendaId: vendaId || null,
      pedidoId: pedidoId ? String(pedidoId) : null,
      ambiente: cfg.ambiente,
      status: "processando",
      valorTotal,
      cpfCliente: cpfLimpo,
      nomeCliente,
      itens: itensFiscais,
      outrasDespesas,
      refExterna: focus.refDaNota(notaId),   // so letras e numeros (exigencia da Focus)
      emitidoPor: usuario || "",
    });
    if (vendaId) {
      await VendaSalaoDB.findByIdAndUpdate(vendaId, { notaFiscalId: nota._id, notaFiscalStatus: "processando" });
    }
  } catch (e) {
    console.error("Erro ao registrar nota:", e.message);
    return { http: 500, corpo: { erro: "Erro ao registrar a nota" } };
  }

  try {
    const r = await emitirNoProvedor(cfg, { nota, itens: itensFiscais, pagamentos, entrega: !vendaId, outrasDespesas });
    await registrarAutorizada(nota, r);
    return { http: 200, corpo: { ok: true, notaId: nota._id, ...r } };
  } catch (e) {
    console.error("Falha na emissao da NFC-e:", e.message);
    // incerto  -> fica "processando" ate alguem consultar (evita nota dupla)
    // definitivo com status SEFAZ -> "rejeitada" (precisa corrigir algo)
    // o resto -> "erro" (pode tentar de novo)
    const status = e.incerto ? "processando" : (e.definitivo && e.statusSefaz ? "rejeitada" : "erro");
    await NotaFiscalDB.findByIdAndUpdate(nota._id, { status, mensagemErro: e.message, statusSefaz: e.statusSefaz || "" });
    if (vendaId) await VendaSalaoDB.findByIdAndUpdate(vendaId, { notaFiscalStatus: status });
    return { http: e.incerto ? 202 : 502, corpo: { erro: e.message, status, notaId: nota._id } };
  }
}

// POST /notas/emitir  { vendaId } ou { pedidoId }, cpfCliente opcional
app.post("/notas/emitir", authMiddleware(["dono"]), async (req, res) => {
  const { vendaId, pedidoId, cpfCliente } = req.body || {};
  if (!vendaId && !pedidoId) return res.status(400).json({ erro: "Informe vendaId ou pedidoId" });

  const cfg = await getConfigFiscal();
  if (!cfg.ativo) return res.status(400).json({ erro: "Emissao de NFC-e desativada nas configuracoes" });
  const faltando = await pendenciasFiscais(cfg);
  if (faltando.length) return res.status(400).json({ erro: "Configuracao fiscal incompleta", faltando });

  const r = await emitirUmaNota({
    vendaId, pedidoId, cpfCliente, cfg,
    usuario: req.user?.nome || req.user?.role || "",
  });
  res.status(r.http).json(r.corpo);
});

// POST /notas/emitir-lote  { vendaIds: [...] }
// Emite varias comandas de uma vez. Sem CPF: uma nota com CPF do cliente e
// pedido na hora, entao vai pelo botao individual. Aqui e "consumidor nao
// identificado", que e o caso de quem so quer regularizar o movimento do dia.
const LOTE_MAX = 100;

app.post("/notas/emitir-lote", authMiddleware(["dono"]), async (req, res) => {
  const { vendaIds } = req.body || {};
  if (!Array.isArray(vendaIds) || !vendaIds.length) {
    return res.status(400).json({ erro: "Informe vendaIds (lista de comandas)" });
  }
  if (vendaIds.length > LOTE_MAX) {
    return res.status(400).json({ erro: "Maximo de " + LOTE_MAX + " comandas por lote. Divida em partes." });
  }

  // Configuracao se confere UMA vez, nao a cada comanda
  const cfg = await getConfigFiscal();
  if (!cfg.ativo) return res.status(400).json({ erro: "Emissao de NFC-e desativada nas configuracoes" });
  const faltando = await pendenciasFiscais(cfg);
  if (faltando.length) return res.status(400).json({ erro: "Configuracao fiscal incompleta", faltando });

  const usuario = req.user?.nome || req.user?.role || "";
  const unicos = [...new Set(vendaIds.map(String))];
  const resultados = [];

  // Em sequencia, de proposito: a numeracao da NFC-e e sequencial e o
  // provedor tem limite de requisicoes. Disparar tudo junto embaralha as duas coisas.
  for (const vendaId of unicos) {
    try {
      const r = await emitirUmaNota({ vendaId, cpfCliente: "", cfg, usuario });
      resultados.push({
        vendaId,
        ok: r.http === 200,
        erro: r.http === 200 ? null : (r.corpo.erro || "falha"),
        detalhes: r.corpo.detalhes || null,
        notaId: r.corpo.notaId || null,
        numero: r.corpo.numero || null,
      });
    } catch (e) {
      console.error("Erro inesperado no lote, venda " + vendaId + ":", e.message);
      resultados.push({ vendaId, ok: false, erro: e.message, detalhes: null, notaId: null, numero: null });
    }
  }

  const autorizadas = resultados.filter(r => r.ok).length;
  res.json({
    total: resultados.length,
    autorizadas,
    falhas: resultados.length - autorizadas,
    resultados,
  });
});

// GET /notas — listagem com filtros
app.get("/notas", authMiddleware(["dono"]), async (req, res) => {
  try {
    const { status, de, ate, page = 1, limit = 100 } = req.query;
    const filtro = {};
    if (status) filtro.status = status;
    if (de || ate) {
      filtro.dataEmissao = {};
      if (de)  { const d = new Date(de);  if (!isNaN(d)) filtro.dataEmissao.$gte = d; }
      if (ate) { const d = new Date(ate); if (!isNaN(d)) filtro.dataEmissao.$lte = d; }
      if (!Object.keys(filtro.dataEmissao).length) delete filtro.dataEmissao;
    }
    const lim = Math.min(500, Math.max(1, parseInt(limit) || 100));
    const skip = (Math.max(1, parseInt(page) || 1) - 1) * lim;
    const lista = await NotaFiscalDB.find(filtro).sort({ dataEmissao: -1 }).skip(skip).limit(lim).lean();
    res.json(lista);
  } catch (e) {
    console.error("Erro ao listar notas:", e.message);
    res.status(500).json({ erro: "Erro ao listar notas" });
  }
});

// GET /notas/resumo — faturamento total vs total com nota emitida.
// Os dois números ficam lado a lado de propósito: no Simples Nacional o
// imposto incide sobre a receita bruta total, não sobre a soma das notas.
app.get("/notas/resumo", authMiddleware(["dono"]), async (req, res) => {
  try {
    const { de, ate } = req.query;
    // Sem periodo informado, usa o periodo aberto do caixa — o mesmo que a
    // tela de vendas mostra, para os dois numeros nunca divergirem
    const ini = de ? new Date(de) : (await periodoAbertoDoCaixa()).inicio;
    const fim = ate ? new Date(ate) : new Date();

    const vendas = await VendaSalaoDB.find({ fechamento: { $gte: ini, $lte: fim } }).lean();
    const pedidos = await PedidoDB.find({ status: "entregue", horario: { $gte: ini, $lte: fim } }).lean();

    const totalSalao = vendas.reduce((s, v) => s + (v.total || 0), 0);
    const totalDelivery = pedidos.reduce((s, p) => s + (p.total || 0), 0);

    const comNota = vendas.filter(v => v.notaFiscalStatus === "autorizada");
    const totalComNota = comNota.reduce((s, v) => s + (v.total || 0), 0);

    res.json({
      periodo: { de: ini, ate: fim },
      faturamentoTotal: parseFloat((totalSalao + totalDelivery).toFixed(2)),
      totalSalao: parseFloat(totalSalao.toFixed(2)),
      totalDelivery: parseFloat(totalDelivery.toFixed(2)),
      comNotaEmitida: parseFloat(totalComNota.toFixed(2)),
      semNotaEmitida: parseFloat((totalSalao - totalComNota).toFixed(2)),
      qtdVendas: vendas.length,
      qtdComNota: comNota.length,
      observacao: "No Simples Nacional o imposto incide sobre a receita bruta total, independente de nota emitida. Confirme a apuracao com o contador.",
    });
  } catch (e) {
    console.error("Erro no resumo fiscal:", e.message);
    res.status(500).json({ erro: "Erro ao gerar resumo" });
  }
});

// GET /notas/:id — uma nota, para o painel mostrar numero, DANFE ou o motivo da falha
app.get("/notas/:id", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Id invalido" });
  try {
    const nota = await NotaFiscalDB.findById(req.params.id).select("-itens -xml -xmlCancelamento").lean();
    if (!nota) return res.status(404).json({ erro: "Nota nao encontrada" });
    res.json(nota);
  } catch (e) {
    console.error("Erro ao ler nota:", e.message);
    res.status(500).json({ erro: "Erro ao ler a nota" });
  }
});

// GET /notas/:id/xml[?tipo=cancelamento] — o XML autorizado (emissão direta),
// para o contador e para guarda fiscal. Sai como download.
app.get("/notas/:id/xml", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Id invalido" });
  try {
    const nota = await NotaFiscalDB.findById(req.params.id).select("chave xml xmlCancelamento status").lean();
    if (!nota) return res.status(404).json({ erro: "Nota nao encontrada" });
    const cancelamento = req.query.tipo === "cancelamento";
    const xml = cancelamento ? nota.xmlCancelamento : nota.xml;
    if (!xml) return res.status(404).json({ erro: cancelamento ? "Esta nota nao tem XML de cancelamento" : "Esta nota nao tem XML guardado aqui" });
    const nome = `NFCe-${nota.chave || nota._id}${cancelamento ? "-cancelamento" : ""}.xml`;
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${nome}"`);
    res.send(xml);
  } catch (e) {
    console.error("Erro ao ler XML da nota:", e.message);
    res.status(500).json({ erro: "Erro ao ler o XML" });
  }
});

// POST /notas/:id/consultar — tira a nota do "processando" perguntando ao provedor
app.post("/notas/:id/consultar", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ erro: "Id invalido" });
  try {
    const nota = await NotaFiscalDB.findById(req.params.id);
    if (!nota) return res.status(404).json({ erro: "Nota nao encontrada" });
    const cfg = await getConfigFiscal();
    const c = await consultarNoProvedor(cfg, nota);
    if (c.situacao === "autorizada") {
      await registrarAutorizada(nota, c.dados);
      return res.json({ ok: true, status: "autorizada", ...c.dados });
    }
    let status = nota.status, mensagem = "";
    if (c.situacao === "rejeitada") { status = "rejeitada"; mensagem = "SEFAZ: " + c.motivo; }
    else if (c.situacao === "inexistente") { status = "erro"; mensagem = "A nota nao chegou ao provedor. Pode emitir de novo."; }
    else if (c.situacao === "cancelada") { status = "cancelada"; }
    else if (c.situacao === "processando") { status = "processando"; mensagem = "Ainda em processamento na SEFAZ. Consulte de novo em instantes."; }
    await NotaFiscalDB.findByIdAndUpdate(nota._id, { status, mensagemErro: mensagem, statusSefaz: c.statusSefaz || nota.statusSefaz });
    if (nota.vendaId) await VendaSalaoDB.findByIdAndUpdate(nota.vendaId, { notaFiscalStatus: status });
    res.json({ ok: true, status, mensagem });
  } catch (e) {
    console.error("Erro ao consultar nota:", e.message);
    res.status(502).json({ erro: e.message });
  }
});

// POST /config/fiscal/testar — confere a ligação sem emitir nada:
// SEFA-PR direto = certificado + status do serviço; Focus = token.
app.post("/config/fiscal/testar", authMiddleware(["dono"]), async (req, res) => {
  const cfg = await getConfigFiscal();
  if (cfg.provedor === "sefapr") {
    let cert;
    try { cert = await certificadoParaSefaPr(cfg); }
    catch (e) { return res.json({ ok: false, mensagem: e.message }); }
    const s = await sefapr.statusServico({ ambiente: cfg.ambiente, cert });
    const amb = cfg.ambiente === "producao" ? "produção" : "homologação";
    return res.json({ ...s, mensagem: `Certificado de ${cert.titular || "?"} válido até ${new Date(cert.validoAte).toLocaleDateString("pt-BR")}. ${s.mensagem} [${amb}]` });
  }
  if (!cfg.apiToken) return res.status(400).json({ ok: false, mensagem: "Salve o token antes de testar." });
  if (cfg.provedor !== "focusnfe") return res.status(400).json({ ok: false, mensagem: "Teste disponivel so para a Focus NFe." });
  res.json(await focus.testarToken(cfg));
});

// POST /notas/:id/cancelar — prazo: 24h na SEFA-PR direta (NPF 100/2014),
// 30 min pelos provedores (regra nacional que eles aplicam)
app.post("/notas/:id/cancelar", authMiddleware(["dono"]), async (req, res) => {
  const { motivo } = req.body || {};
  if (!motivo || String(motivo).trim().length < 15) {
    return res.status(400).json({ erro: "Motivo do cancelamento deve ter ao menos 15 caracteres (exigencia da SEFAZ)" });
  }
  try {
    const nota = await NotaFiscalDB.findById(req.params.id);
    if (!nota) return res.status(404).json({ erro: "Nota nao encontrada" });
    if (nota.status !== "autorizada") return res.status(400).json({ erro: "So e possivel cancelar nota autorizada" });

    const prazo = Number(nota.prazoCancelamentoMin) || 30;
    const minutos = (Date.now() - new Date(nota.dataAutorizacao).getTime()) / 60000;
    if (minutos > prazo) {
      const texto = prazo >= 60 ? `${Math.round(prazo / 60)} h` : `${prazo} min`;
      return res.status(400).json({ erro: `Prazo de cancelamento da NFC-e (${texto}) expirado. Fale com o contador.` });
    }

    const cfg = await getConfigFiscal();
    const r = await cancelarNoProvedor(cfg, nota, String(motivo).trim());

    await NotaFiscalDB.findByIdAndUpdate(nota._id, {
      status: "cancelada", dataCancelamento: new Date(), motivoCancelamento: String(motivo).trim(),
      ...(r?.protocolo ? { protocoloCancelamento: r.protocolo } : {}),
      ...(r?.xml ? { xmlCancelamento: r.xml } : {}),
    });
    if (nota.vendaId) await VendaSalaoDB.findByIdAndUpdate(nota.vendaId, { notaFiscalStatus: "cancelada" });
    res.json({ ok: true });
  } catch (e) {
    console.error("Erro ao cancelar nota:", e.message);
    res.status(502).json({ erro: e.message });
  }
});

// ── RESET (apagar dados de teste) ────────────────────────────
app.post("/reset/dados-teste", authMiddleware(["dono"]), async (req, res) => {
  // O botão "Zerar dados de teste" estava no painel de produção e apagava as
  // vendas, fechamentos e movimentações REAIS (auditoria de 21/12/2026). Só
  // roda num servidor de teste que liga isto de propósito.
  if (process.env.PERMITIR_RESET_DADOS !== "1") {
    return res.status(403).json({ erro: "Desativado: este servidor guarda os dados reais da casa." });
  }
  const { confirmar } = req.body;
  if (confirmar !== "CONFIRMAR_RESET") return res.status(400).json({ erro: "Confirmação incorreta" });
  try {
    const [pedidos, vendas, avaliacoes, fidelidade, fechamentos, movEstoque] = await Promise.all([
      PedidoDB.deleteMany({}),
      VendaSalaoDB.deleteMany({}),
      AvaliacaoDB.deleteMany({}),
      FidelidadeDB.deleteMany({}),
      FechamentoDB.deleteMany({}),
      MovEstoqueDB.deleteMany({}),
    ]);
    // Zera quantidades do estoque mas mantém o cadastro
    await EstoqueDB.updateMany({}, { quantidade: 0, alertaEnviado: false });
    res.json({
      ok: true,
      apagados: {
        pedidos: pedidos.deletedCount,
        vendasSalao: vendas.deletedCount,
        avaliacoes: avaliacoes.deletedCount,
        fidelidade: fidelidade.deletedCount,
        fechamentos: fechamentos.deletedCount,
        movimentacoesEstoque: movEstoque.deletedCount,
      },
      mantidos: "cardápio, configurações, garçons, cupons e cadastro do estoque",
    });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// ── MESAS: SINCRONIZAÇÃO ENTRE APARELHOS ──────────────────────
// O garçom lança no celular, o caixa vê no PC. Antes cada aparelho tinha o
// seu salão no localStorage e eles nunca se falavam.

// GET /mesas — o estado do salão no dia operacional de hoje
// Mesa que ficou aberta com itens na virada do dia (06:00) vem para o salao
// de hoje, com a marca de quando foi aberta. A regra esta em salao/virada.js.
// Registro de dia anterior nao muda mais (toda rota grava no dia de hoje),
// entao basta conferir de tempos em tempos, nao a cada consulta dos aparelhos.
const DIAS_VIRADA = 7;
const VIRADA_INTERVALO_MS = process.env.VIRADA_INTERVALO_MS !== undefined ? Number(process.env.VIRADA_INTERVALO_MS) : 10 * 60 * 1000;
let viradaConferida = { dia: "", em: 0 };
async function trazerMesasDaVirada(hoje) {
  if (viradaConferida.dia === hoje && Date.now() - viradaConferida.em < VIRADA_INTERVALO_MS) return;
  const limite = diaOperacional(new Date(Date.now() - DIAS_VIRADA * 86400000));
  const antigas = await MesaSalaoDB.find({ dataStr: { $lt: hoje, $gte: limite }, levadaPara: { $exists: false } })
    .select("mesaId dataStr dados").lean();
  if (antigas.length) {
    const idsDeHoje = (await MesaSalaoDB.find({ dataStr: hoje }).select("mesaId").lean()).map(m => m.mesaId);
    const { trazer, encerrar } = decidirVirada(antigas, idsDeHoje);
    for (const t of trazer) {
      try {
        await MesaSalaoDB.create({ mesaId: t.mesaId, dataStr: hoje, dados: t.dados, versao: 1, porQuem: "virada do dia" });
        console.log(`Mesa ${t.mesaId} ficou aberta em ${t.dataStr}: trazida para o salao de ${hoje}`);
      } catch (e) {
        if (e.code !== 11000) throw e;   // outro aparelho trouxe no mesmo instante
      }
    }
    if (encerrar.length) await MesaSalaoDB.updateMany({ _id: { $in: encerrar } }, { $set: { levadaPara: hoje } });
  }
  viradaConferida = { dia: hoje, em: Date.now() };
}

app.get("/mesas", authMiddleware(["dono", "garcom"]), async (req, res) => {
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco indisponivel" });
  // Falha aqui nao pode derrubar o mapa do salao
  try { await trazerMesasDaVirada(diaOperacional()); }
  catch (e) { console.error("Erro ao trazer mesas da virada do dia:", e.message); }
  try {
    const lista = await MesaSalaoDB.find({ dataStr: diaOperacional() })
      .select("mesaId dados versao porQuem updatedAt").lean();
    res.json({
      dia: diaOperacional(),
      mesas: lista.map(m => ({ mesaId: m.mesaId, dados: m.dados, versao: m.versao, porQuem: m.porQuem, em: m.updatedAt })),
    });
  } catch (e) {
    console.error("Erro ao listar mesas:", e.message);
    res.status(500).json({ erro: "Erro ao carregar as mesas" });
  }
});

// PUT /mesas/:mesaId  { dados, versao }
// versao = a que o aparelho tinha quando comecou a editar. Se o servidor ja
// estiver adiante, recusa e devolve o estado atual — assim dois garcons na
// mesma mesa nao apagam o lancamento um do outro.
app.put("/mesas/:mesaId", authMiddleware(["dono", "garcom"]), async (req, res) => {
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco indisponivel" });
  const mesaId = parseInt(req.params.mesaId);
  if (!Number.isFinite(mesaId)) return res.status(400).json({ erro: "Mesa invalida" });

  const { dados, versao } = req.body || {};
  if (!dados || typeof dados !== "object") return res.status(400).json({ erro: "dados obrigatorios" });

  const dataStr = diaOperacional();
  const quem = req.user?.nome || req.user?.role || "";

  try {
    const atual = await MesaSalaoDB.findOne({ dataStr, mesaId }).lean();

    // Primeira gravação do dia para esta mesa
    if (!atual) {
      const criada = await MesaSalaoDB.create({ mesaId, dataStr, dados, versao: 1, porQuem: quem });
      await baixarRodadas(mesaId, dados);
      return res.status(201).json({ ok: true, versao: criada.versao });
    }

    // Sem versao, o aparelho nao sabe o que existe no servidor: gravar por cima
    // apagaria o que outro aparelho fez (inclusive um fechamento).
    const esperada = Number(versao);
    if (versao === undefined || versao === null || !Number.isFinite(esperada) || esperada !== atual.versao) {
      return res.status(409).json({
        erro: "Essa mesa foi alterada em outro aparelho",
        versao: atual.versao,
        dados: atual.dados,
        porQuem: atual.porQuem,
      });
    }

    const novo = await MesaSalaoDB.findOneAndUpdate(
      { dataStr, mesaId, versao: atual.versao },   // trava: so grava se ninguem passou na frente
      { $set: { dados, porQuem: quem }, $inc: { versao: 1 } },
      { new: true }
    ).lean();

    // Perdeu a corrida entre o findOne e o update
    if (!novo) {
      const agora = await MesaSalaoDB.findOne({ dataStr, mesaId }).lean();
      return res.status(409).json({ erro: "Essa mesa foi alterada em outro aparelho", versao: agora?.versao, dados: agora?.dados });
    }
    await baixarRodadas(mesaId, dados);
    res.json({ ok: true, versao: novo.versao });
  } catch (e) {
    // Indice unico: dois aparelhos criaram a mesma mesa ao mesmo tempo
    if (e.code === 11000) {
      const agora = await MesaSalaoDB.findOne({ dataStr, mesaId }).lean().catch(() => null);
      return res.status(409).json({ erro: "Essa mesa foi criada em outro aparelho", versao: agora?.versao, dados: agora?.dados });
    }
    console.error("Erro ao salvar mesa:", e.message);
    res.status(500).json({ erro: "Erro ao salvar a mesa" });
  }
});

// DELETE /mesas — zera o salao do dia (usado pelo "zerar salão" do painel)
// POST /mesas/:mesaId/liberar — o adm solta uma mesa presa sem gerar venda.
// Fechar de novo gravaria a venda em dobro (e excluir a venda nao devolve o
// estoque); por isso existe este caminho, com motivo obrigatorio e registro.
app.post("/mesas/:mesaId/liberar", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco indisponivel" });
  const mesaId = parseInt(req.params.mesaId);
  if (!Number.isFinite(mesaId)) return res.status(400).json({ erro: "Mesa invalida" });
  const motivo = String(req.body?.motivo || "").trim().slice(0, 200);
  if (motivo.length < 5) return res.status(400).json({ erro: "Diga o motivo (ex.: conta ja paga, pedido cancelado)" });
  const dataStr = diaOperacional();
  const quem = req.user?.nome || req.user?.role || "";
  try {
    for (let tentativa = 0; tentativa < 6; tentativa++) {
      const atual = await MesaSalaoDB.findOne({ dataStr, mesaId }).lean();
      if (!atual) return res.json({ ok: true, dados: null });   // nada no servidor: o painel zera sozinho
      const novo = await MesaSalaoDB.findOneAndUpdate(
        { dataStr, mesaId, versao: atual.versao },
        { $set: { dados: mesaZeradaServidor(atual.dados), porQuem: quem }, $inc: { versao: 1 } },
        { new: true }
      ).lean();
      if (novo) {
        await LiberacaoMesaDB.create({ mesaId, dataStr, antes: atual.dados, motivo, porQuem: quem });
        console.log(`Mesa ${mesaId} liberada sem venda por ${quem}: ${motivo}`);
        return res.json({ ok: true, versao: novo.versao, dados: novo.dados });
      }
    }
    res.status(409).json({ erro: "A mesa esta sendo alterada agora; tente de novo" });
  } catch (e) {
    console.error("Erro ao liberar mesa:", e.message);
    res.status(500).json({ erro: "Erro ao liberar a mesa" });
  }
});

// POST /mesas/:mesaId/transferir  { destino, scIds?, versao, versaoDestino }
// Troca de mesa. As duas mesas mudam aqui, de uma vez: se o painel gravasse
// cada uma por conta propria, um garcom mexendo na mesa de destino no mesmo
// instante fazia o aparelho adotar a versao dele — e os itens sumiam das duas.
// versao/versaoDestino: o que o aparelho estava vendo. Se alguem mexeu
// depois, recusa e devolve o estado atual para a pessoa conferir.
app.post("/mesas/:mesaId/transferir", authMiddleware(["dono", "garcom"]), async (req, res) => {
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco indisponivel" });
  const mesaId = parseInt(req.params.mesaId);
  const destinoId = parseInt(req.body?.destino);
  if (!Number.isFinite(mesaId) || !Number.isFinite(destinoId)) return res.status(400).json({ erro: "Mesa invalida" });
  if (destinoId >= 900) return res.status(400).json({ erro: "Nao da para trocar para essa mesa" });
  const { scIds, versao, versaoDestino } = req.body || {};
  const dataStr = diaOperacional();
  const quem = req.user?.nome || req.user?.role || "";

  const estado = (doc) => doc ? { versao: doc.versao, dados: doc.dados } : null;
  try {
    const [orig, dest] = await Promise.all([
      MesaSalaoDB.findOne({ dataStr, mesaId }).lean(),
      MesaSalaoDB.findOne({ dataStr, mesaId: destinoId }).lean(),
    ]);
    if (!orig) return res.status(409).json({ erro: "A mesa ainda nao chegou ao servidor. Espere uns segundos e tente de novo." });
    const mudouOrigem = Number(versao) !== orig.versao;
    const mudouDestino = (dest?.versao ?? null) !== (versaoDestino === undefined || versaoDestino === null ? null : Number(versaoDestino));
    if (mudouOrigem || mudouDestino) {
      return res.status(409).json({
        erro: `A mesa ${mudouOrigem ? mesaId : destinoId} foi alterada em outro aparelho. Confira e tente de novo.`,
        origem: estado(orig), destino: estado(dest),
      });
    }

    let r;
    try { r = transferirMesa(orig.dados, dest?.dados || null, { destinoId, scIds }); }
    catch (e) { return res.status(e.status || 400).json({ erro: e.message, origem: estado(orig), destino: estado(dest) }); }

    // Destino primeiro: se algo falhar no meio, o pedido fica nas duas mesas
    // (da para corrigir), nunca em nenhuma.
    let novoDest;
    if (dest) {
      novoDest = await MesaSalaoDB.findOneAndUpdate(
        { dataStr, mesaId: destinoId, versao: dest.versao },
        { $set: { dados: r.destino, porQuem: quem }, $inc: { versao: 1 } },
        { new: true }
      ).lean();
    } else {
      try { novoDest = (await MesaSalaoDB.create({ mesaId: destinoId, dataStr, dados: r.destino, versao: 1, porQuem: quem })).toObject(); }
      catch (e) { if (e.code !== 11000) throw e; novoDest = null; }
    }
    const recusar = async () => {
      const [o, d] = await Promise.all([
        MesaSalaoDB.findOne({ dataStr, mesaId }).lean(),
        MesaSalaoDB.findOne({ dataStr, mesaId: destinoId }).lean(),
      ]);
      return res.status(409).json({ erro: "As mesas foram alteradas agora mesmo. Confira e tente de novo.", origem: estado(o), destino: estado(d) });
    };
    if (!novoDest) return recusar();

    const novaOrig = await MesaSalaoDB.findOneAndUpdate(
      { dataStr, mesaId, versao: orig.versao },
      { $set: { dados: r.origem, porQuem: quem }, $inc: { versao: 1 } },
      { new: true }
    ).lean();
    if (!novaOrig) {
      // Alguem mexeu na origem no meio: desfaz o destino, se ninguem mexeu nele
      await MesaSalaoDB.findOneAndUpdate(
        { dataStr, mesaId: destinoId, versao: novoDest.versao },
        { $set: { dados: dest ? dest.dados : mesaZeradaServidor({ id: destinoId }), porQuem: quem }, $inc: { versao: 1 } }
      ).catch(() => {});
      return recusar();
    }

    console.log(`Troca de mesa por ${quem}: ${mesaId} -> ${destinoId} (${r.movidas.map(m => m.de).join(", ") || "sem comandas"}${r.juntou ? ", juntou" : ""})`);
    res.json({ ok: true, juntou: r.juntou, movidas: r.movidas, origem: estado(novaOrig), destino: estado(novoDest) });
  } catch (e) {
    console.error("Erro ao trocar de mesa:", e.message);
    res.status(500).json({ erro: "Erro ao trocar de mesa" });
  }
});

// Remove UMA mesa extra do dia (a 17, a 18...). So se estiver livre: mesa com
// pedido nao some por engano. Os outros aparelhos param de ve-la no poll.
app.delete("/mesas/:mesaId", authMiddleware(["dono", "garcom"]), async (req, res) => {
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco indisponivel" });
  const mesaId = parseInt(req.params.mesaId);
  if (!Number.isFinite(mesaId)) return res.status(400).json({ erro: "Mesa invalida" });
  try {
    const atual = await MesaSalaoDB.findOne({ dataStr: diaOperacional(), mesaId }).lean();
    if (atual && atual.dados?.status && atual.dados.status !== "livre") {
      return res.status(409).json({ erro: "Mesa " + mesaId + " esta ocupada; feche a comanda antes de remover" });
    }
    const r = await MesaSalaoDB.deleteOne({ dataStr: diaOperacional(), mesaId });
    res.json({ ok: true, removida: r.deletedCount });
  } catch (e) {
    console.error("Erro ao remover mesa:", e.message);
    res.status(500).json({ erro: "Erro ao remover a mesa" });
  }
});

app.delete("/mesas", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco indisponivel" });
  try {
    // Mesa com algo para cobrar fica: o "Zerar operação" do painel apagava a
    // comanda aberta sem venda e sem registro (auditoria de 21/12/2026).
    const doDia = await MesaSalaoDB.find({ dataStr: diaOperacional() }).select("_id mesaId dados").lean();
    const mantidas = doDia.filter(m => temItensNaMesa(m.dados)).map(m => m.mesaId);
    const vazias = doDia.filter(m => !temItensNaMesa(m.dados)).map(m => m._id);
    const r = await MesaSalaoDB.deleteMany({ _id: { $in: vazias } });
    console.log(`Salao do dia zerado por ${req.user?.nome || req.user?.role}: ${r.deletedCount} mesas${mantidas.length ? ` (mantidas com consumo: ${mantidas.join(", ")})` : ""}`);
    res.json({ ok: true, removidas: r.deletedCount, mantidas });
  } catch (e) {
    console.error("Erro ao zerar mesas:", e.message);
    res.status(500).json({ erro: "Erro ao zerar as mesas" });
  }
});

// ══════════════════════════════════════════════════════════════
// FILA DE IMPRESSÃO
// ══════════════════════════════════════════════════════════════
// A impressora térmica é Bluetooth e aceita UMA conexão por vez — ela fica
// pareada no aparelho do caixa. O celular do garçom não tem como falar com
// ela. Então o garçom não imprime: ele enfileira, e o aparelho do caixa
// (a "estação de impressão") consome a fila e imprime.
//
// Quem já tem a impressora na mão imprime direto e nem passa por aqui.

const CLAIM_TIMEOUT_MS = 60 * 1000;   // job travado em "processando" volta para a fila
const FILA_MAX_TENTATIVAS = 3;

// POST /impressao — garçom (ou qualquer um sem impressora) põe na fila
app.post("/impressao", authMiddleware(["dono", "garcom"]), async (req, res) => {
  const { tipo, dados } = req.body || {};
  if (!["cozinha", "recibo", "delivery"].includes(tipo)) {
    return res.status(400).json({ erro: "tipo deve ser cozinha, recibo ou delivery" });
  }
  if (!dados || typeof dados !== "object") return res.status(400).json({ erro: "dados obrigatorios" });
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco indisponivel — imprima direto no caixa" });

  try {
    const job = await ImpressaoDB.create({
      tipo,
      dados,
      origem: req.user?.nome || req.user?.role || "",
    });
    res.status(201).json({ ok: true, id: job._id });
  } catch (e) {
    console.error("Erro ao enfileirar impressao:", e.message);
    res.status(500).json({ erro: "Erro ao enfileirar" });
  }
});

// POST /impressao/reservar — a estação pega os próximos jobs para imprimir.
// Reserva de forma atômica para dois aparelhos-estação não imprimirem o mesmo.
app.post("/impressao/reservar", authMiddleware(["dono", "garcom"]), async (req, res) => {
  if (!mongoPronto()) return res.json({ jobs: [] });
  const limite = Math.min(parseInt(req.body?.limite) || 5, 20);
  const estacao = req.user?.nome || req.user?.role || "estacao";

  try {
    // Devolve para a fila o que alguma estação pegou e não concluiu
    await ImpressaoDB.updateMany(
      { status: "processando", reservadoEm: { $lt: new Date(Date.now() - CLAIM_TIMEOUT_MS) } },
      { $set: { status: "pendente" }, $unset: { reservadoPor: "", reservadoEm: "" } }
    );

    const jobs = [];
    for (let i = 0; i < limite; i++) {
      const job = await ImpressaoDB.findOneAndUpdate(
        { status: "pendente", tentativas: { $lt: FILA_MAX_TENTATIVAS } },
        { $set: { status: "processando", reservadoPor: estacao, reservadoEm: new Date() }, $inc: { tentativas: 1 } },
        { sort: { createdAt: 1 }, new: true }
      ).lean();
      if (!job) break;
      jobs.push({ id: job._id, tipo: job.tipo, dados: job.dados, origem: job.origem, tentativas: job.tentativas });
    }
    res.json({ jobs });
  } catch (e) {
    console.error("Erro ao reservar jobs de impressao:", e.message);
    res.status(500).json({ erro: "Erro ao reservar" });
  }
});

// POST /impressao/:id/concluir  { ok, erro, semConexao }
app.post("/impressao/:id/concluir", authMiddleware(["dono", "garcom"]), async (req, res) => {
  const { ok, erro, semConexao } = req.body || {};
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco indisponivel" });
  try {
    const job = await ImpressaoDB.findById(req.params.id).lean();
    if (!job) return res.status(404).json({ erro: "Job nao encontrado" });

    if (ok) {
      await ImpressaoDB.findByIdAndUpdate(req.params.id, {
        $set: { status: "impresso", impressoEm: new Date() }, $unset: { erro: "" },
      });
    } else if (semConexao) {
      // A impressora caiu: o ticket nao tem defeito. Volta para a fila sem
      // gastar tentativa — antes, tres quedas seguidas e o pedido da cozinha
      // era dado como perdido.
      await ImpressaoDB.findByIdAndUpdate(req.params.id, {
        $set: { status: "pendente", tentativas: Math.max(0, (job.tentativas || 0) - 1), erro: String(erro || "impressora desconectada").slice(0, 300) },
        $unset: { reservadoPor: "", reservadoEm: "" },
      });
    } else {
      // Ainda tem tentativa sobrando? Volta para a fila. Senão desiste.
      const desistir = (job.tentativas || 0) >= FILA_MAX_TENTATIVAS;
      await ImpressaoDB.findByIdAndUpdate(req.params.id, {
        $set: { status: desistir ? "erro" : "pendente", erro: String(erro || "falha na impressao").slice(0, 300) },
        $unset: { reservadoPor: "", reservadoEm: "" },
      });
    }
    res.json({ ok: true });
  } catch (e) {
    console.error("Erro ao concluir job de impressao:", e.message);
    res.status(500).json({ erro: "Erro ao concluir" });
  }
});

// GET /impressao/status — quanto tem esperando (badge no painel)
app.get("/impressao/status", authMiddleware(["dono", "garcom"]), async (req, res) => {
  if (!mongoPronto()) return res.json({ pendentes: 0, erros: 0 });
  try {
    const [pendentes, erros] = await Promise.all([
      ImpressaoDB.countDocuments({ status: { $in: ["pendente", "processando"] } }),
      ImpressaoDB.countDocuments({ status: "erro" }),
    ]);
    res.json({ pendentes, erros });
  } catch { res.json({ pendentes: 0, erros: 0 }); }
});

// DELETE /impressao/erros — limpa o que falhou de vez
app.delete("/impressao/erros", authMiddleware(["dono"]), async (req, res) => {
  try {
    const r = await ImpressaoDB.deleteMany({ status: "erro" });
    res.json({ ok: true, removidos: r.deletedCount });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// POST /impressao/erros/reenviar — devolve para a fila o que tinha desistido
// (a impressora voltou, o papel foi trocado...)
app.post("/impressao/erros/reenviar", authMiddleware(["dono"]), async (req, res) => {
  if (!mongoPronto()) return res.status(503).json({ erro: "Banco indisponivel" });
  try {
    const r = await ImpressaoDB.updateMany(
      { status: "erro" },
      { $set: { status: "pendente", tentativas: 0 }, $unset: { erro: "", reservadoPor: "", reservadoEm: "" } }
    );
    res.json({ ok: true, reenviados: r.modifiedCount });
  } catch (e) { res.status(500).json({ erro: e.message }); }
});

// GET /ia/status — o motivo real da ultima falha, so para o dono.
// Fica fora do /health porque a mensagem da API pode citar chave e modelo.
app.get("/ia/status", authMiddleware(["dono"]), (req, res) => {
  res.json({
    modelo: MODELO_IA,
    ok: !ultimaFalhaIA,
    ultimaFalha: ultimaFalhaIA,
    // "ok" so quer dizer que a ultima chamada nao falhou. O painel precisa
    // saber tambem se o robo tem como trabalhar: chave e WhatsApp ligados.
    temChave: !!ENV.ANTHROPIC_KEY,
    whatsapp: whatsappStatus,
  });
});

// ── HEALTH ────────────────────────────────────────────────────
app.get("/health", (req, res) => res.json({
  status: "ok", versao: "5.1",
  whatsapp: whatsappStatus,
  // Nao expoe detalhe tecnico aqui (rota publica) — so diz se a IA esta em falha
  ia: ultimaFalhaIA ? "com falha" : "ok",
  mongodb: mongoose.connection.readyState === 1 ? "conectado" : "memória",
  aberto: estaAberto(),
  pedidos: pedidos.length,
  avaliacoes: avaliacoes.length,
  cupons: cupons.filter(c => c.ativo).length,
  uptime: Math.floor(process.uptime()) + "s",
  // O que este servidor já sabe fazer. O painel sai no Vercel na hora e o
  // servidor só reinicia depois do fechamento: até lá o painel esconde o que
  // o servidor velho recusaria (a cortesia, 09/12/2026).
  recursos: ["cortesia", "dinheiroDevolvido"],
}));

// ── START ─────────────────────────────────────────────────────
app.listen(ENV.PORT, async () => {
  console.log(`
  ╔══════════════════════════════════════════════════╗
  ║   👑 Império dos Espetos — Backend v5            ║
  ║   Porta: ${ENV.PORT}  — WhatsApp via Baileys          ║
  ║                                                  ║
  ║   QR Code do WhatsApp: pelo painel (WhatsApp)    ║
  ║   GET /health    → status geral                  ║
  ╚══════════════════════════════════════════════════╝
  `);
  await conectarMongo().catch(e => console.error("Falha ao conectar Mongo:", e.message));
  // Nao derruba o servidor se o WhatsApp nao subir: a API precisa responder
  await conectarWhatsApp().catch(e => console.error("Falha ao iniciar WhatsApp:", e.message));
});

// ── REDE DE SEGURANCA ────────────────────────────────────────
// Handler de erro do Express: sem ele, erro sincrono devolvia stack trace HTML
app.use((err, req, res, next) => {
  console.error("Erro nao tratado na rota", req.method, req.path, "-", err?.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ erro: "Erro interno do servidor" });
});

// Sem isso, qualquer promise rejeitada fora de try/catch encerra o processo no Node 18+
process.on("unhandledRejection", (motivo) => {
  console.error("[unhandledRejection]", motivo?.message || motivo);
});
process.on("uncaughtException", (err) => {
  console.error("[uncaughtException]", err?.message || err);
  // Nao chama process.exit: PM2 reinicia se o processo realmente morrer,
  // mas erros isolados nao devem derrubar o atendimento inteiro.
});
