import { MapView } from "./map/MapView";
import {
  useAreaData,
  useRoofController,
  useShadowController,
} from "./state/effects";
import { Panel } from "./ui/Panel";

export function App() {
  useAreaData();
  const sim = useShadowController();
  useRoofController();
  return (
    <div className="app">
      <MapView />
      <Panel sim={sim} />
    </div>
  );
}
