/** The app's DataSource: static files today (`VITE_DATA_BASE`, default /data); an API-backed one later. */
import { StaticDataSource, type DataSource } from "./source";

export const dataSource: DataSource = new StaticDataSource();
