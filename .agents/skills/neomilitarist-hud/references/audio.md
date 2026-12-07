# Audio diegético (WK1-HUD-004)

Archivos: `src/lib/audio/**` y `src/components/hud/command-bar/audio-switch.tsx`. Nada más.

## Contrato del módulo

| Función | Comportamiento |
|---|---|
| `unlock()` | Llamada solo desde un manejador de gesto (`pointerdown`, `keydown`, `click`). Crea el `AudioContext` si no existe y llama a `resume()` si está `suspended`. |
| `play(cue)` | Si el sonido está desactivado, o no hay contexto, o `document.hidden`: no hace nada. Si se llama dentro de un gesto, puede llamar antes a `unlock()`. |
| `setEnabled(on)` | Cambia la ganancia maestra en el acto (`gain.cancelScheduledValues(t)` + `gain.setValueAtTime(on ? level : 0, t)`). No espera a la red. |

- El módulo no toca `window` ni crea el contexto al importarse: así funciona en el prerenderizado y en Vitest.
- Sonidos provocados por eventos sin gesto (tarjeta nueva por Realtime) usan `play()` y por tanto callan hasta que el usuario haya interactuado.
- `OscillatorNode` y `AudioBufferSourceNode` son de un solo uso: crea uno por sonido, `stop()` al final de la envolvente y desconecta en `onended`.
- `exponentialRampToValueAtTime` no acepta 0: baja a `0.0001`.
- Limita la cadencia (por ejemplo, un mismo sonido como máximo cada 60 ms) para que una ráfaga de eventos no se acumule.

## Envolvente seca (patrón)

```ts
function blip(ctx: AudioContext, out: AudioNode, freq: number, ms: number, type: OscillatorType = "square") {
  const t = ctx.currentTime;
  const osc = new OscillatorNode(ctx, { type, frequency: freq });
  const env = new GainNode(ctx, { gain: 0 });
  env.gain.setValueAtTime(0, t);
  env.gain.linearRampToValueAtTime(0.12, t + 0.003); // ataque de 3 ms
  env.gain.exponentialRampToValueAtTime(0.0001, t + ms / 1000);
  osc.connect(env).connect(out);
  osc.start(t);
  osc.stop(t + ms / 1000 + 0.01);
  osc.onended = () => { osc.disconnect(); env.disconnect(); };
}
```

Para ruido: un `AudioBuffer` mono de la duración del sonido relleno con `Math.random() * 2 - 1`, pasado por un `BiquadFilterNode` (`bandpass` o `highpass`) y la misma envolvente. Genera el búfer una vez y reutilízalo.

## Catálogo (valores de partida, se ajustan de oído)

Todos entre 20 y 80 ms y con volumen bajo: el sonido confirma una acción, no la celebra.

| Cue | Disparador | Síntesis sugerida |
|---|---|---|
| `tick` | Switch de protocolo, interruptor de audio al activarse | Cuadrada ~1800 Hz, 20 ms |
| `approve` | APROBAR | Triangular ~660 Hz, 45 ms |
| `edit` | EDITAR | Triangular ~990 Hz, 25 ms |
| `abort` | ABORTAR | Ruido `bandpass` ~1200 Hz, 60 ms |
| `capture` | Enviar en la Terminal de Captura | Ruido `highpass` ~3000 Hz, 25 ms |
| `lockdown` | Activar o desactivar LOCKDOWN | Cuadrada ~220 Hz, 80 ms |
| `incoming` | Tarjeta nueva (sin gesto: solo si el contexto ya corre) | Sinusoidal ~1320 Hz, 30 ms |

Sin melodías, sin acordes ascendentes de "logro", sin sonidos en bucle.

## Preferencia

- Estado inicial: el valor de `users.sound_enabled` si ya se leyó; si no, desactivado. Aun activado, nada suena antes del primer gesto. El borrador de `supabase-rls-hitl` pone `default false`; el valor definitivo lo fija el contrato de WK1-ARC-001 **[validar]**.
- Al pulsar el interruptor: primero `setEnabled` (instantáneo), después la escritura en `users.sound_enabled` desde el navegador (columna permitida por los privilegios por columna). Si la escritura falla, no reactives el sonido; muestra el error desde mensajes.
- Filtro de la fila en la escritura: `users.id` = id de la sesión (en `users` la identidad es `id`, no `user_id`, según el borrador de `supabase-rls-hitl`; confirmar en el contrato de WK1-ARC-001 **[validar]**). Solo `.update()`: `.upsert()` exige INSERT, que el navegador no tiene, y falla.
- Modo Demo: solo en memoria, sin persistencia ni red.
- El interruptor es un `<button role="switch" aria-checked>` con texto visible desde mensajes.
- iOS/iPadOS: el interruptor físico de silencio puede silenciar Web Audio **[validar]**; no es un fallo del producto.

## Pruebas (Vitest)

- Importar el módulo no construye `AudioContext` (espía sobre el constructor global simulado).
- `play()` sin gesto previo no crea nodos.
- `setEnabled(false)` deja la ganancia maestra en 0 en el mismo tick.
- Ningún archivo de audio en el repo: `git ls-files --cached --others --exclude-standard "*.mp3" "*.wav" "*.ogg" "*.m4a"` sale vacío.
