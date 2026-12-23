import type { Metadata } from 'next';

import { LegalPage, type LegalSection } from '@/components/legal/legal-page';

export const metadata: Metadata = {
  title: 'Política de privacidade',
  description:
    'Quais dados o Phzm Hotel trata, por quê, por quanto tempo e como pedir exportação ou anonimização.',
};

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
      <ul>
        <li>
          Mercado Pago: processa os pagamentos por Pix da reserva direta e da assinatura, e recebe
          os dados necessários à cobrança (valor, e-mail e documento do pagador).
        </li>
        <li>
          Railway: hospedagem do sistema e do banco de dados, com os dados armazenados em ambiente
          protegido.
        </li>
        <li>
          Resend: envia os e-mails transacionais do sistema, como convites de equipe e comunicações
          operacionais, e recebe apenas os dados necessários para o envio (endereço de e-mail e
          conteúdo da mensagem).
        </li>
      </ul>
    ),
  },
  {
    title: '7. Segurança',
    body: (
      <p>
        Cada hotel enxerga somente os seus próprios dados, garantido no banco de dados. Senhas são
        cifradas, as conexões usam HTTPS e as ações sensíveis ficam registradas em auditoria. Nenhum
        sistema é totalmente imune; em caso de incidente relevante, avisaremos os hotéis afetados.
      </p>
    ),
  },
  {
    title: '8. Contato e atualizações',
    body: (
      <p>
        Dúvidas sobre privacidade podem ser enviadas ao e-mail de suporte indicado no sistema. Esta
        política pode mudar; a versão vigente aparece no topo desta página.
      </p>
    ),
  },
];

export default function PrivacidadePage() {
  return (
    <LegalPage
      title="Política de privacidade"
      intro="Como tratamos os dados de hóspedes e da equipe do hotel, em linguagem direta."
      sections={SECTIONS}
    />
  );
}
