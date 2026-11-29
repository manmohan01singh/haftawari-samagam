// Old-browser shims FIRST (smart-TV fault, 30 Nov 2026): they must be
// installed before App, navigation and the supabase client load.
import './src/lib/compat';
import { registerRootComponent } from 'expo';

import App from './App';

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(App);
