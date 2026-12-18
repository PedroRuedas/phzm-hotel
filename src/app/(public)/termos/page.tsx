import type { Metadata } from 'next';

import { LegalPage, type LegalSection } from '@/components/legal/legal-page';
import { PLANS, ROOM_TOLERANCE, TRIAL_DAYS } from '@/modules/billing/plans';

export const metadata: Metadata = {
  title: 'Termos de uso',
  description: 'As regras de uso do Phzm Hotel, a assinatura e as responsabilidades de cada parte.',
};

const SECTIONS: readonly LegalSection[] = [
  {
    title: '1. O que é o Phzm Hotel',
    body: (
      <p>
        O Phzm Hotel é um sistema online de gestão para pousadas e pequenos hotéis: mapa de
        reservas, tarifas, vitrine de reserva direta, controle de hóspedes e cobrança por Pix. Ao
        criar a conta, a pessoa que cadastra o hotel declara ter poder para contratar em nome dele.
      </p>
    ),
  },
  {
    title: '2. Conta e acesso',
    body: (
      <>
        <p>
          Quem cria a conta passa a ser a Dona ou o Dono do hotel e responde pelas pessoas que
          convidar para a equipe. Guarde sua senha com cuidado e avise-nos se suspeitar de uso
          indevido. Cada hotel tem os seus dados separados dos demais.
        </p>
      </>
    ),
  },
  {
    title: '3. Teste grátis e planos',
    body: (
      <>
        <p>
          Todo hotel novo tem {TRIAL_DAYS} dias de teste, sem cartão. Durante o teste vale o limite
          do maior plano. Depois dele, o hotel escolhe um plano e paga por Pix:
        </p>
        <ul>
          {Object.values(PLANS).map((plan) => (
            <li key={plan.label}>
              {plan.label}: até {plan.rooms} quartos ativos.
            </li>
          ))}
        </ul>
        <p>
          O plano aceita até {ROOM_TOLERANCE} quartos ativos além do limite. Para ter mais, é
          preciso trocar de plano. O plano anual equivale a 10 mensalidades. Os valores vigentes
          ficam na página de preços e na tela de assinatura.
        </p>
      </>
    ),
  },
  {
    title: '4. Pagamento, atraso e suspensão',
    body: (
      <>
        <p>
          A assinatura é paga adiantada, por Pix. Se o pagamento atrasar, o acesso muda por etapas:
        </p>
        <ul>
          <li>de 1 a 7 dias de atraso: o hotel segue funcionando, com avisos;</li>
          <li>
            de 8 a 59 dias: o hotel fica restrito. Quem já está hospedado continua sendo atendido
            (check-out, pagamentos e consumo), mas novas reservas ficam bloqueadas;
          </li>
          <li>
            a partir de 60 dias: a conta é suspensa. Os dados são mantidos e o pagamento regulariza
            o acesso.
          </li>
        </ul>
      </>
    ),
  },
  {
    title: '5. Cancelamento',
    body: (
      <p>
        O hotel pode deixar de renovar quando quiser; não há multa. Pode também pedir a exportação
        dos seus dados antes de encerrar. O que já foi pago pelo período em curso não é devolvido,
        salvo nos casos previstos em lei.
      </p>
    ),
  },
  {
    title: '6. Responsabilidades do hotel',
    body: (
      <ul>
        <li>
          cadastrar dados verdadeiros e manter tarifas, quartos e disponibilidade atualizados;
        </li>
        <li>
          tratar os dados dos hóspedes conforme a lei e a nossa Política de privacidade, na posição
          de controlador desses dados;
        </li>
        <li>
          responder pelo atendimento ao hóspede, pelas reservas vendidas e pelas regras de
          cancelamento que definir.
        </li>
      </ul>
    ),
  },
  {
    title: '7. Responsabilidades do Phzm Hotel',
    body: (
      <p>
        Mantemos o sistema no ar com esforço razoável, fazemos cópias de segurança e protegemos os
        dados com isolamento por hotel. Podem ocorrer interrupções para manutenção ou por falha de
        terceiros (como o Mercado Pago e a hospedagem). Não respondemos por lucros cessantes
        decorrentes dessas interrupções.
      </p>
    ),
  },
  {
    title: '8. Mudanças nestes termos',
    body: (
      <p>
        Podemos atualizar estes termos. A versão aceita fica registrada junto à conta. Em mudança
        relevante, avisaremos o Dono do hotel com antecedência pelo e-mail cadastrado.
      </p>
    ),
  },
  {
    title: '9. Contato e foro',
    body: (
      <p>
        Dúvidas sobre estes termos podem ser enviadas ao e-mail de suporte indicado no sistema. Fica
        eleito o foro do domicílio do hotel contratante, ressalvadas as regras de proteção ao
        consumidor.
      </p>
    ),
  },
];

export default function TermosPage() {
  return (
    <LegalPage
      title="Termos de uso"
      intro="Texto simples, em português, sobre o que esperamos de você e o que você pode esperar de nós."
      sections={SECTIONS}
    />
  );
}
