<script lang="ts">
  import { onDestroy } from "svelte";
  import { preferences } from "$domain/preferences";
  import { tabs } from "$domain/tabs";
  import {
    decodeWeatherPlace,
    findWeatherCities,
    type WeatherPlace,
  } from "$shared/lib/sail-weather";
  import * as m from "$shared/i18n/messages";
  import SettingsRow from "$shared/ui/SettingsRow";
  import Field from "$shared/ui/Field";
  import Button from "$shared/ui/Button";
  let query = $state("");
  let results = $state<WeatherPlace[]>([]);
  let loading = $state(false);
  let failure = $state("");
  let controller: AbortController | undefined;
  let live = true;
  let saved = $derived(decodeWeatherPlace(preferences.value("ui.newtab-weather-place")));
  let privateWindow = $derived(tabs.profile()?.kind === "incognito");
  onDestroy(() => {
    live = false;
    controller?.abort();
  });
  async function search() {
    if (privateWindow || query.trim().length < 2) return;
    controller?.abort();
    const request = new AbortController();
    controller = request;
    loading = true;
    failure = "";
    results = [];
    try {
      const cities = await findWeatherCities(query, request.signal);
      if (request.signal.aborted) return;
      results = cities;
      if (!cities.length) failure = m.ntp_weather_no_city();
    } catch {
      if (!request.signal.aborted) failure = m.ntp_weather_failed();
    } finally {
      if (!request.signal.aborted) loading = false;
    }
  }
  async function choose(place: WeatherPlace | null) {
    if (privateWindow) return;
    await preferences.set("ui.newtab-weather-place", place ? JSON.stringify(place) : "");
    if (!live) return;
    if (preferences.saveFailed()) failure = m.ntp_weather_failed();
    else {
      results = [];
      query = "";
    }
  }
</script>

<SettingsRow
  settingId="ntp.weather-city"
  title={m.ntp_weather_city()}
  description={m.ntp_weather_help()}
>
  <div class="weather-city">
    {#if saved}<p>{saved.name}</p>{/if}
    <form
      onsubmit={(event) => {
        event.preventDefault();
        void search();
      }}
    >
      <Field
        label={m.ntp_weather_city()}
        labelHidden
        bind:value={query}
        maxlength={100}
        placeholder={m.ntp_weather_city_placeholder()}
        error={failure || undefined}
        disabled={loading || preferences.saving() || privateWindow}
      />
      <Button type="submit" disabled={loading || query.trim().length < 2 || privateWindow}
        >{m.ntp_weather_search()}</Button
      >
    </form>
    {#if results.length}<ul>
        {#each results as place (JSON.stringify(place))}<li>
            <Button disabled={preferences.saving()} onclick={() => void choose(place)}
              >{place.name}</Button
            >
          </li>{/each}
      </ul>{/if}
    {#if saved}<Button
        disabled={preferences.saving() || privateWindow}
        onclick={() => void choose(null)}>{m.ntp_weather_clear()}</Button
      >{/if}
    <small
      >{m.ntp_weather_sources()}
      <a href="https://open-meteo.com/" target="_blank" rel="noreferrer">Open-Meteo</a>
      &middot; <a href="https://www.weather.gov/" target="_blank" rel="noreferrer">NWS</a></small
    >
  </div>
</SettingsRow>

<style>
  .weather-city {
    display: grid;
    gap: 8px;
    max-inline-size: 420px;
  }

  form {
    display: flex;
    align-items: start;
    gap: 8px;
  }

  form :global(.ui-field) {
    min-inline-size: 0;
    flex: 1;
  }

  p {
    margin: 0;
    color: var(--color-text);
  }

  ul {
    display: grid;
    gap: 5px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  small {
    color: var(--color-muted);
  }

  a {
    color: inherit;
    text-decoration: underline;
  }
</style>
