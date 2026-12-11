'use client';

import dynamic from 'next/dynamic';
import { useState } from 'react';

import { Button } from '@/components/ui/button';

const RoomViewer3D = dynamic(
  () => import('@/components/room-3d/room-viewer-3d').then((module) => module.RoomViewer3D),
  {
    ssr: false,
    loading: () => (
      <p role="status" className="grid h-96 place-items-center text-muted-foreground">
        Carregando quarto 3D…
      </p>
    ),
  },
);

interface ReservationRoom {
  id: string;
  roomName: string;
  roomTypeName: string;
  premium: boolean;
}

export function ReservationRoom3D({ rooms }: { rooms: ReservationRoom[] }) {
  const [selectedId, setSelectedId] = useState(rooms[0]?.id);
  const room = rooms.find(({ id }) => id === selectedId) ?? rooms[0];
  if (!room) return null;

  return (
    <aside
      aria-labelledby="quarto-3d"
      className="flex min-w-0 flex-col gap-4 self-start lg:sticky lg:top-6"
    >
      <h2 id="quarto-3d" className="text-xl font-semibold tracking-tight">
        Quarto em 3D
      </h2>
      {rooms.length > 1 && (
        <div role="group" aria-label="Selecionar quarto" className="flex flex-wrap gap-2">
          {rooms.map((item) => (
            <Button
              type="button"
              key={item.id}
              aria-pressed={item.id === room.id}
              variant={item.id === room.id ? 'default' : 'outline'}
              onClick={() => setSelectedId(item.id)}
            >
              Quarto {item.roomName}
            </Button>
          ))}
        </div>
      )}
      <RoomViewer3D {...room} />
    </aside>
  );
}
