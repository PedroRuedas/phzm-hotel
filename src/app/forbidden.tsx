import { StatusPage } from '@/components/status-page';

export default function Forbidden() {
  return (
    <StatusPage code="403" title="Esta porta está fechada para você">
      <p>
        Sua conta não tem acesso a esta página. Se precisa entrar aqui, peça ao responsável pelo
        hotel para ajustar o seu papel na equipe.
      </p>
    </StatusPage>
  );
}
