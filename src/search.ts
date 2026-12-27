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

  // The full hint doesn't fit the phone top bar; it gets a short one there.
  const full = field.placeholder;
  const phone = matchMedia('(max-width: 640px)');
  const fitPlaceholder = () => (field.placeholder = phone.matches ? 'Place or lat, lon' : full);
  fitPlaceholder();
  phone.addEventListener('change', fitPlaceholder);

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
      const button = Object.assign(document.createElement('button'), { type: 'button', textContent: place.display_name });
      button.addEventListener('click', () => {
        const [s, n, w, e] = place.boundingbox.map(Number);
        map.fitBounds([[w, s], [e, n]], { maxZoom: 15, padding: 40, duration: 800 });
        close();
      });
      const li = document.createElement('li');
      li.append(button);
      list.append(li);
    }
    // Nominatim results are OpenStreetMap data (ODbL): credit it with them.
    const credit = document.createElement('li');
    credit.className = 'muted small';
    credit.innerHTML = 'Search data © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap contributors</a>';
    list.append(credit);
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
  // MapLibre's built-in control does the live tracking (watchPosition, follow
  // mode, accuracy circle). Its own button is hidden; ours triggers it.
  const geolocate = new maplibregl.GeolocateControl({
    positionOptions: { enableHighAccuracy: true },
    // Follow with a straight pan rather than the default fly (zoom-out-and-back) on each fix.
    fitBoundsOptions: { maxZoom: 15, linear: true, duration: 1000, easing: (t) => t },
    trackUserLocation: true,
  });
  map.addControl(geolocate);
  geolocate.on('error', () =>
    toast('Couldn’t get your location. Check that location is allowed for this site, or search instead.', 6000),
  );

  const button = $('locate');
  geolocate.on('trackuserlocationstart', () => button.setAttribute('aria-pressed', 'true'));
  geolocate.on('trackuserlocationend', () => button.setAttribute('aria-pressed', 'false'));

  button.addEventListener('click', () => {
    // Browsers only give location to https:// pages (and localhost).
    if (!window.isSecureContext)
      return toast('Location needs a secure (https://) page. Open the app over https, or search for the place instead.', 6000);
    geolocate.trigger();
  });
}

function parseLatLng(text: string) {
  const m = text.match(/^(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) return;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : undefined;
}
