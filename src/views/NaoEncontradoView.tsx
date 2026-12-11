import { ViewName } from '../types';
import ErroView from './ErroView';

interface NaoEncontradoViewProps {
  onNavigate: (view: ViewName) => void;
}

export default function NaoEncontradoView({ onNavigate }: NaoEncontradoViewProps) {
  return <ErroView codigo={404} onNavigate={onNavigate} />;
}
