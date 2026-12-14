import { HashRouter, Routes, Route, Navigate } from 'react-router-dom';
import { WhatsAppProvider } from './context/WhatsAppContext';
import Layout from './components/Layout';
import Connect from './page/Connect';
import Reminders from './page/Reminders';
import Logs from './page/Logs';

function App() {
  return (
    <WhatsAppProvider>
      <HashRouter>
        <Layout>
          <Routes>
            <Route path="/" element={<Connect />} />
            <Route path="/reminders" element={<Reminders />} />
            <Route path="/logs" element={<Logs />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Layout>
      </HashRouter>
    </WhatsAppProvider>
  );
}

export default App;
