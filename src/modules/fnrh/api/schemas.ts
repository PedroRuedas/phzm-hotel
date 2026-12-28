/**
 * Respostas da API v2 da FNRH validadas por Zod, escritas a partir do swagger copiado
 * (`docs/superpowers/refs/fnrh-api-v2-swagger-2026-12-22.json`). Só os campos que o app lê; o
 * resto é descartado. Os `required` do swagger usam nomes que não existem nas propriedades
 * (§5.4.4), então aqui só é obrigatório o que o app precisa para seguir (os ids).
 */
import { z } from 'zod';

/** String opcional do governo (o swagger usa `""` como padrão). */
const text = z.string().nullish();
const id = z.union([z.string().min(1), z.number().int()]).transform(String);

/** `{ id, label }` dos domínios e das listas de opção. */
const option = z.object({ id, label: z.string() });

/** `Genero_DTOListRecord`, `MotivoViagem_DTOListRecord`... */
export const domainListResponse = z.object({ dados: z.array(option) });

/** `HospedagemCompleta_ResponseRecord` (resposta do `POST /hospedagem/registrar`). */
export const registerResponse = z.object({
  dados: z.object({
    reserva: z.object({ reserva_id: id }),
    dados_hospedes: z
      .array(
        z.object({
          hospede_id: id,
          hospede: z.object({ is_principal: z.boolean().nullish() }).nullish(),
        }),
      )
      .nullish(),
  }),
});

/** `Reserva_StrListPagination_DTO2Record` (`GET /reservas`). */
export const reservationsPageResponse = z.object({
  dados: z.array(z.object({ reserva_id: id, numero_reserva: text })).nullish(),
});

/** `A_HospedeHospedeSummaryListRecord` (`GET /reservas/{id}/hospedes`). */
export const reservationGuestsResponse = z.object({
  dados: z
    .array(
      z.object({
        pessoa: z.object({ numero: text }).nullish(),
        hospede: z.object({ hospede_id: id }),
      }),
    )
    .nullish(),
});

/** `PessoaIdentifierRecord` (`POST /pessoas`). */
export const personIdResponse = z.object({ pessoa_id: id });

/** `DocumentoAlerta_DTODTO_PessoaRecord` (`GET /pessoas/documento/{tipo}/{numero}`). */
export const personByDocumentResponse = z.object({
  dados: z.object({ id }).nullish(),
});

/** `HospedeIdentifierRecord` (`POST /reservas/{id}/hospedes`). */
export const guestIdResponse = z.object({ hospede_id: id });

/** `A_HospedeListItem_DTOListPagination_DTO2Record` (`GET /hospedes/pre-checkins`). */
export const precheckinListResponse = z.object({
  dados: z
    .array(
      z.object({
        hospede_id: id,
        nome: text,
        nome_social: text,
        PaisNacionalidade_id: text,
        genero: text,
        data_nascimento: text,
        numero_documento: text,
        tipo_documento: text,
      }),
    )
    .nullish(),
});

const optionRef = z.object({ id: id.nullish(), label: text }).nullish();

/** `A_HospedePessoaViewRecord` (`GET /hospedes/{id}`): só a parte da pessoa. */
export const guestDetailResponse = z.object({
  dados: z.object({
    Pessoa: z
      .object({
        documento: z.object({ numero_documento: text, tipo_documento: optionRef }).nullish(),
        dado_pessoal: z
          .object({
            nome: text,
            nome_social: text,
            genero: optionRef,
            data_nascimento: text,
            raca_id: optionRef,
            deficiencia: z
              .object({ possui_deficiencia: optionRef, tipo_deficiencia: optionRef })
              .nullish(),
            PaisNacionalidade_id: text,
          })
          .nullish(),
        contato: z
          .object({
            email: text,
            telefone: text,
            endereco: z
              .object({
                PaisResidencia_id: text,
                cep: text,
                logradouro: text,
                numero: text,
                complemento: text,
                bairro: text,
                cidade: z
                  .object({
                    id: z.number().int().nullish(),
                    estado: z.object({ uf: text }).nullish(),
                  })
                  .nullish(),
              })
              .nullish(),
          })
          .nullish(),
      })
      .nullish(),
  }),
});
