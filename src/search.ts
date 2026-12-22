// Place search (OpenStreetMap Nominatim) and "my location".

import maplibregl, { type Map as MLMap } from 'maplibre-gl';
import { $, toast } from './ui';

const NOMINATIM = 'https://nominatim.openstreetmap.org/search';

interface Place {
  display_name: string;
  boundingbox: [string, string, string, string]; // south, north, west, east
}

export function bindSearch(map: MLMap) {
  const form = $<HTMLFormElement>('search');
  const field = $<HTMLInputElement>('search-input');
  const list = $('search-results');

  const close = () => {
    list.hidden = true;
    field.blur();
  };

  const showMessage = (text: string) => {
    list.innerHTML = '';
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = text;
    list.append(li);
    list.hidden = false;
  };

  const showPlaces = (places: Place[]) => {
    if (!places.length) return showMessage('No places found');
    list.innerHTML = '';
    for (const place of places) {
      const li = document.createElement('li');
      li.tabIndex = 0;
      li.textContent = place.display_name;
      const go = () => {
        const [s, n, w, e] = place.boundingbox.map(Number);
        map.fitBounds([[w, s], [e, n]], { maxZoom: 15, padding: 40, duration: 800 });
        close();
      };
      li.addEventListener('click', go);
      li.addEventListener('keydown', (ev) => ev.key === 'Enter' && go());
      list.append(li);
    }
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const query = field.value.trim();
    if (!query) return;

    // Coordinates work offline, with no lookup.
    const coords = parseLatLng(query);
    if (coords) {
      map.flyTo({ center: [coords.lng, coords.lat], zoom: Math.max(map.getZoom(), 14) });
      return close();
    }

    showMessage('Searching…');
    try {
      // Nominatim policy: search on submit only, never as-you-type.
      const res = await fetch(`${NOMINATIM}?format=jsonv2&limit=6&q=${encodeURIComponent(query)}`);
      if (!res.ok) throw new Error(String(res.status));
      showPlaces(await res.json());
    } catch {
      showMessage(navigator.onLine ? 'Search failed — try again' : 'Offline — paste coordinates like 37.74, -119.57');
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (!(e.target as HTMLElement).closest('.search')) list.hidden = true;
  });
}

export function bindLocate(map: MLMap) {
  let marker: maplibregl.Marker | undefined;

  $('locate').addEventListener('click', () => {
    // Browsers only give location to https:// pages (and localhost).
    if (!window.isSecureContext)
      return toast('Location needs a secure (https://) page. Open the app over https, or search for the place instead.', 6000);
    if (!navigator.geolocation) return toast('Location isn’t available in this browser.');
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        const at: [number, number] = [coords.longitude, coords.latitude];
        marker ??= new maplibregl.Marker({ element: Object.assign(document.createElement('div'), { className: 'user-dot' }) });
        marker.setLngLat(at).addTo(map);
        map.flyTo({ center: at, zoom: Math.max(map.getZoom(), 15) });
      },
      (err) =>
        toast(
          err.code === err.PERMISSION_DENIED
            ? 'Location permission is off for this site. Allow it in the browser’s settings, or search instead.'
            : `Couldn’t get your location: ${err.message}`,
          6000,
        ),
      { enableHighAccuracy: true, timeout: 15_000 },
    );
  });
}

function parseLatLng(text: string) {
  const m = text.match(/^(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) return;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : undefined;
}
