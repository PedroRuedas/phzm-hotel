import type { HotelFloorPlan, RoomPosition } from '../floor-plan';

const standard = 'Apto Standard Simples';
const luxury = 'Apto Luxo';
const circulation = { columns: 17, stairColumn: 8 };

function evenRooms(first: number, last: number): RoomPosition[] {
  return Array.from({ length: (last - first) / 2 + 1 }, (_, i) => ({
    number: String(first + i * 2).padStart(2, '0'),
  }));
}

export const hotelLiderFloorPlan = {
  categories: [
    {
      name: standard,
      filterLabel: 'Standard Simples',
      description: 'Apartamento para até três pessoas, com banheiro privativo.',
      amenities: ['Banheiro privativo'],
      prices: [18000, 23000, 31000],
    },
    {
      name: luxury,
      filterLabel: 'Luxo',
      description: 'Apartamento da categoria Luxo para até três pessoas, com banheiro privativo.',
      amenities: ['Banheiro privativo'],
      prices: [20000, 26000, 33000],
      premium: true,
    },
  ],
  floors: [
    {
      id: '1',
      label: '1º Andar',
      landmark: 'Escada',
      architecture: { ...circulation, level: '01', stairLabel: 'Escada para o Térreo' },
      wings: [
        { id: '01', label: 'Ala 01', category: standard, rooms: evenRooms(2, 30) },
        { id: '02', label: 'Ala 02', category: luxury, rooms: evenRooms(68, 94) },
      ],
    },
    {
      id: '0',
      label: 'Térreo',
      landmark: 'Recepção / Escada',
      architecture: {
        ...circulation,
        level: '00',
        stairLabel: 'Escada para o 1º Andar',
        reception: 'Recepção / Entrada principal',
      },
      wings: [
        {
          id: '01',
          label: 'Ala 01',
          category: standard,
          rooms: [
            { number: '32' },
            {
              number: '33',
              side: 'opposite',
              note: 'Único apartamento de número ímpar do hotel, do outro lado do corredor.',
            },
            ...evenRooms(34, 44),
          ],
        },
        { id: '02', label: 'Ala 02', category: luxury, rooms: evenRooms(46, 66) },
      ],
    },
  ],
} satisfies HotelFloorPlan;
