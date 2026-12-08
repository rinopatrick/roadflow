// Start screen + tutorial banner. Owns all start-screen DOM listeners.
import { toast } from './ui.js';
import { sfx } from './audio.js';
import { PROFILES } from './mapProfiles.js';
import { DIFFICULTIES } from './rules.js';
import { Terrain } from './terrain.js';
import { starterRegion } from './camera.js';
import { ui } from './ui/controller.js';

export function normaliseNewGameOptions({ seedText = '', profile = 'plains', difficulty = 'normal', fallbackSeed = 1 } = {}) {
  const parsed = /^\d+$/.test(String(seedText).trim()) ? parseInt(String(seedText).trim(), 10) : fallbackSeed;
  return {
    seed: Number.isInteger(parsed) && parsed >= 0 ? parsed : fallbackSeed,
    profile: PROFILES.includes(profile) ? profile : 'plains',
    difficulty: Object.hasOwn(DIFFICULTIES, difficulty) ? difficulty : 'normal',
  };
}

export function showStartScreen(visible) {
  ui.set({ dialog: visible ? 'help' : null });
}

function readStartOptions() {
  return normaliseNewGameOptions({
    seedText: document.getElementById('newCitySeed')?.value,
    profile: document.getElementById('newCityProfile')?.value,
    difficulty: document.getElementById('newCityDifficulty')?.value,
    fallbackSeed: (Math.random() * 1e9) | 0,
  });
}

function updateStartPreview() {
  const el = document.getElementById('newCityPreview');
  if (!el) return;
  const options = readStartOptions();
  const region = starterRegion(new Terrain(options.seed, { profile: options.profile }));
  el.textContent = `${options.profile} · seed ${options.seed} · ${options.difficulty} · starter near ${region.x},${region.y}`
    + (region.fallback ? ` (${region.reason})` : '');
}

export function initStartScreen(ctx) {
  const seedInput = document.getElementById('newCitySeed');
  if (seedInput && !seedInput.value) seedInput.value = String((Math.random() * 1e9) | 0);
  for (const id of ['newCitySeed', 'newCityProfile', 'newCityDifficulty']) {
    document.getElementById(id)?.addEventListener('input', updateStartPreview);
    document.getElementById(id)?.addEventListener('change', updateStartPreview);
  }
  document.getElementById('btnCopySeed')?.addEventListener('click', async () => {
    const seed = document.getElementById('newCitySeed')?.value ?? '';
    try {
      await navigator.clipboard.writeText(seed);
      toast('Seed copied.');
    } catch {
      toast(`Seed: ${seed}`);
    }
    sfx.click();
  });
  updateStartPreview();

  const startNew = (tutorial) => {
    ctx.setTutorialMode(tutorial);
    ctx.newGame(readStartOptions());
    showStartScreen(false);
    if (tutorial) ctx.updateTutorial();
    sfx.click();
  };
  document.getElementById('btnTutorial')?.addEventListener('click', () => startNew(true));
  document.getElementById('btnSandbox')?.addEventListener('click', () => startNew(false));
  document.getElementById('btnContinue')?.addEventListener('click', () => {
    showStartScreen(false);
    if (ctx.loadFromSave()) toast('City loaded.');
    else ctx.newGame(readStartOptions());
    sfx.click();
  });
  document.getElementById('btnSkipTutorial')?.addEventListener('click', () => {
    ctx.setTutorialMode(false);
    document.getElementById('tutorialBanner').hidden = true;
    sfx.click();
  });
}
