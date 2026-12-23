import { LegalSections, type LegalSection } from '@/components/legal/legal-page';

/**
 * E-mail de suporte, escrito fixo de propósito (spec §5.9): o texto jurídico não muda sem mudar de
 * versão, então não vem de variável de ambiente.
 */
const CONTACT_EMAIL = 'suporte@phzm.com.br';

/** Política de privacidade, versão 2026-12-22 (operadores reais, spec §5.9): texto congelado. Mudar o texto é publicar uma versão nova (`src/modules/billing/terms.ts`). */
const SECTIONS: readonly LegalSection[] = [
  {
    title: '1. Quem é quem',
    body: (
      <p>
        O hotel é o controlador dos dados dos seus hóspedes e da sua equipe. O Phzm Hotel atua como
        operador: trata esses dados apenas para prestar o serviço contratado pelo hotel, conforme a
        Lei Geral de Proteção de Dados (LGPD, Lei 13.709/2018).
      </p>
    ),
  },
  {
    title: '2. Dados que tratamos',
    body: (
      <>
        <p>Dados de hóspedes, informados pelo hóspede ou pela recepção:</p>
        <ul>
          <li>nome, e-mail e telefone;</li>
          <li>
            documento de identificação e data de nascimento, quando a ficha de hospedagem pede;
          </li>
          <li>datas da estadia, quarto, consumo e pagamentos (valor, forma e situação);</li>
          <li>observações da recepção sobre a estadia.</li>
        </ul>
        <p>Dados da equipe do hotel:</p>
        <ul>
          <li>nome, e-mail e senha (guardada de forma cifrada, nunca em texto aberto);</li>
          <li>
            papel no hotel e registro das ações feitas no sistema, sem dados pessoais do hóspede.
          </li>
        </ul>
        <p>
          Dados de cobrança da assinatura: o CPF ou CNPJ do responsável pela cobrança, guardado
          cifrado.
        </p>
      </>
    ),
  },
  {
    title: '3. Para que usamos e base legal',
    body: (
      <ul>
        <li>
          Executar a reserva e a hospedagem, e emitir cobranças: execução de contrato (LGPD, art.
          7º, V).
        </li>
        <li>
          Cumprir obrigações legais, como a ficha nacional de registro de hóspedes e a guarda de
          registros fiscais: obrigação legal (art. 7º, II).
        </li>
        <li>
          Manter o sistema seguro e evitar fraudes, com registros de acesso: legítimo interesse
          (art. 7º, IX).
        </li>
        <li>
          Enviar mensagens opcionais ao hóspede, quando o hotel as ativa: consentimento (art. 7º,
          I), que pode ser retirado.
        </li>
      </ul>
    ),
  },
  {
    title: '4. Por quanto tempo guardamos',
    body: (
      <p>
        Os dados ficam enquanto o hotel mantiver a conta e pelo prazo que a lei exigir para os
        registros de hospedagem e de pagamento. Depois do encerramento da conta, os dados pessoais
        são anonimizados ou eliminados, salvo o que precisarmos guardar por obrigação legal ou para
        defesa em processos.
      </p>
    ),
  },
  {
    title: '5. Seus direitos: exportação e anonimização',
    body: (
      <>
        <p>
          O titular pode pedir ao hotel a confirmação do tratamento, o acesso, a correção e a
          eliminação dos seus dados. O sistema já oferece ao hotel:
        </p>
        <ul>
          <li>exportação dos dados de um hóspede em arquivo;</li>
          <li>
            anonimização do hóspede: os dados pessoais são apagados e a estadia permanece só como
            registro financeiro, sem identificar a pessoa.
          </li>
        </ul>
        <p>Peça diretamente ao hotel onde se hospedou; ele aciona essas funções no sistema.</p>
      </>
    ),
  },
  {
    title: '6. Com quem compartilhamos (operadores)',
    body: (
      <>
        <p>
          Usamos estes fornecedores para prestar o serviço. Cada um recebe só o necessário para a
          sua função:
        </p>
        <ul>
          <li>
            Oracle Cloud: hospedagem do sistema e do banco de dados, com os dados armazenados em
            ambiente protegido.
          </li>
          <li>
            Cloudflare: DNS e proteção do acesso ao sistema e, quando o envio de documentos estiver
            ativo, armazenamento dos arquivos.
          </li>
          <li>
            Resend: envio dos e-mails transacionais do sistema, como convites de equipe, avisos de
            cobrança e de senha e comunicações operacionais. Recebe apenas o necessário para o
            envio: o endereço de e-mail e o conteúdo da mensagem.
          </li>
          <li>
            Sentry: registro de erros do sistema, com dados técnicos e sem dados pessoais de
            hóspedes.
          </li>
          <li>
            Mercado Pago: processa os pagamentos da reserva direta e da assinatura, e recebe os
            dados necessários à cobrança (valor, e-mail e documento do pagador).
          </li>
          <li>
            A partir da ativação pelo hotel: Meta (WhatsApp), para as mensagens ao hóspede, e a API
            da Ficha Nacional de Registro de Hóspedes (FNRH, gov.br), para o envio da ficha exigido
            por lei.
          </li>
        </ul>
      </>
    ),
  },
  {
    title: '7. Transferência internacional',
    body: (
      <p>
        Alguns fornecedores, como Sentry, Resend e Cloudflare, tratam dados fora do Brasil. Nesses
        casos, a transferência é feita apenas para prestar o serviço e com fornecedores que adotam
        medidas de segurança compatíveis com a LGPD.
      </p>
    ),
  },
  {
    title: '8. Segurança',
    body: (
      <p>
        Cada hotel enxerga somente os seus próprios dados, garantido no banco de dados. Senhas são
        cifradas, as conexões usam HTTPS e as ações sensíveis ficam registradas em auditoria. Nenhum
        sistema é totalmente imune; em caso de incidente relevante, avisaremos os hotéis afetados.
      </p>
    ),
  },
  {
    title: '9. Encarregado, contato e atualizações',
    body: (
      <p>
        O contato do encarregado pelo tratamento de dados do Phzm Hotel é o e-mail{' '}
        <a href={`mailto:${CONTACT_EMAIL}`} className="underline underline-offset-4">
          {CONTACT_EMAIL}
        </a>
        . Use-o também para dúvidas sobre privacidade. Esta política pode mudar; a versão vigente
        aparece no topo desta página e, em mudança relevante, o Dono do hotel é avisado com
        antecedência.
      </p>
    ),
  },
];

export default function Privacidade20261222() {
  return <LegalSections sections={SECTIONS} />;
}
