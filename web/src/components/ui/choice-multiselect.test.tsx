import { useState } from 'react'
import { afterEach, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ChoiceMultiSelect } from './choice-multiselect'

afterEach(cleanup)
it('keeps multiple choices, clears them and closes with Escape',async()=>{
    function Picker(){const [values,setValues]=useState<string[]>([]);return <ChoiceMultiSelect label="Speakers" values={values} onChange={setValues} options={[{value:'old',label:'Former Agent'},{value:'new',label:'Manager'}]}/>}
    render(<Picker/>);const trigger=screen.getByRole('combobox',{name:'Speakers'})
    fireEvent.click(trigger)
    const old=await screen.findByRole('option',{name:'Former Agent'})
    fireEvent.click(old);fireEvent.click(screen.getByRole('option',{name:'Manager'}))
    expect(old.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('option',{name:'Manager'}).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('listbox').getAttribute('aria-multiselectable')).toBe('true')
    fireEvent.click(screen.getByRole('button',{name:'Clear'}))
    expect(old.getAttribute('aria-selected')).toBe('false')
    fireEvent.keyDown(old,{key:'Escape'})
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
})
